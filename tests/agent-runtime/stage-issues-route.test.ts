import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import type { CourseIssue } from '@openmaic/dsl';

import { createFakeDocumentStore } from './_fake-document-store';
import { makeDocument, makeSlideScene } from './_stage-fixtures';
import type { CourseStore } from '@/lib/server/agent-runtime/course-tools';
import type { AppScene } from '@/lib/types/stage';

const mocks = vi.hoisted(() => ({
  persistenceConfigured: true,
  resolveRequestOwnerId: vi.fn(),
  fakeStore: null as ReturnType<typeof createFakeDocumentStore> | null,
  storeOwner: vi.fn(),
  /** Every lookup of the request owner's tts slot, with its arguments. */
  mediaConnections: [] as unknown[][],
  /** What that slot resolves to; a thrown error when it cannot be read. */
  ttsConnection: null as unknown,
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isServerPersistenceConfigured: () => mocks.persistenceConfigured,
}));
vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getOwnerScopedDocumentStore: async (owner: unknown) => {
    mocks.storeOwner(owner);
    return mocks.fakeStore!.store;
  },
}));
vi.mock('@/lib/server/model-config/media', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  serverMediaConnection: (...args: unknown[]) => {
    mocks.mediaConnections.push(args);
    return mocks.ttsConnection instanceof Error
      ? Promise.reject(mocks.ttsConnection)
      : Promise.resolve(mocks.ttsConnection);
  },
}));

import { buildDslCourseTools } from '@/lib/server/agent-runtime/dsl-tools';
import { createCapabilityMap } from '@/lib/server/agent-runtime/capability-tools';
import { GET } from '@/app/api/stages/[id]/issues/route';

const STAGE_ID = 'stage-1';
const OWNER = 'owner-1';

/** A narration provider that can synthesize: the tts slot as a ready workspace has it. */
const USABLE_TTS = {
  providerId: 'minimax-tts',
  apiKey: 'key',
  managed: true,
  userEndpoint: false,
  origin: 'configuration',
};

const unvoiced: AppScene = {
  ...makeSlideScene('scene_unvoiced', STAGE_ID, 2, 'Unvoiced'),
  actions: [{ id: 'act-2', type: 'speech', text: 'No voice yet' }],
};
const dangling: AppScene = {
  ...makeSlideScene('scene_cue', STAGE_ID, 1, 'Cue'),
  actions: [
    { id: 'act-3', type: 'speech', text: 'Look here', audioId: 'asset-3' },
    { id: 'cue-3', type: 'spotlight', elementId: 'el-gone' },
  ],
};
/** Out of page order on purpose: nothing in the answer depends on the stored order. */
const issuesCourse = () =>
  makeDocument(STAGE_ID, 'Course', [
    dangling,
    makeSlideScene('scene_empty', STAGE_ID, 3, 'Empty'),
    unvoiced,
  ]);

/** NextRequest's own init type, so `signal: null` (DOM RequestInit) is not required. */
type NextInit = ConstructorParameters<typeof NextRequest>[1];

function call(handler: typeof GET, id = STAGE_ID, init: NextInit = {}) {
  const req = new NextRequest(`http://localhost/api/stages/${id}/issues`, init);
  return handler(req, { params: Promise.resolve({ id }) });
}

async function listIssues(id = STAGE_ID): Promise<CourseIssue[]> {
  const response = await call(GET, id);
  expect(response.status).toBe(200);
  return ((await response.json()) as { issues: CourseIssue[] }).issues;
}

/** What an answer says, without the order it says it in. */
const described = (issues: CourseIssue[]) =>
  issues
    .map((issue) =>
      [
        issue.kind,
        issue.sceneId,
        issue.actionId ?? '',
        issue.elementId ?? '',
        issue.evidence ?? '',
      ].join('|'),
    )
    .sort();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mediaConnections.length = 0;
  mocks.persistenceConfigured = true;
  mocks.resolveRequestOwnerId.mockReturnValue(OWNER);
  mocks.ttsConnection = USABLE_TTS;
  mocks.fakeStore = createFakeDocumentStore();
  mocks.fakeStore.docs.set(STAGE_ID, issuesCourse());
});

describe('GET /api/stages/[id]/issues', () => {
  it('lists every issue of the saved document', async () => {
    expect(await described(await listIssues())).toEqual([
      'dangling-cue|scene_cue|cue-3|el-gone|',
      'empty-actions|scene_empty|||',
      // Narration without audio is marked: the audio may still be on the owner's device.
      'speech-without-audio|scene_unvoiced|act-2||local-audio-unchecked',
    ]);
  });

  it('lists every issue, with no cap', async () => {
    mocks.fakeStore!.docs.set(
      STAGE_ID,
      makeDocument(
        STAGE_ID,
        'Long',
        Array.from({ length: 60 }, (_, index) => makeSlideScene(`scene_${index}`, STAGE_ID, index)),
      ),
    );
    const issues = await listIssues();
    expect(issues).toHaveLength(60);
  });

  it.each([
    ['turned off', 'off'],
    ['unassigned', null],
    ['browser speech', { providerId: 'browser-native-tts' }],
    ['a slot that cannot be read', new Error('connection reset')],
  ])('leaves narration out when the workspace cannot synthesize it (%s)', async (_case, tts) => {
    mocks.ttsConnection = tts;
    const kinds = (await listIssues()).map((issue) => issue.kind);
    expect(kinds).not.toContain('speech-without-audio');
    expect(kinds.sort()).toEqual(['dangling-cue', 'empty-actions']);
  });

  it("lists what the agent's list_course_issues lists for the same document", async () => {
    const listed = await listIssues();
    const tool = buildDslCourseTools({
      store: {
        loadDocument: async (id: string) => structuredClone(mocks.fakeStore!.docs.get(id)),
      } as unknown as CourseStore,
      stageAccess: async () => ({ kind: 'owned' as const }),
      onCheckpoint: () => undefined,
      capabilities: createCapabilityMap({ tts: true }),
    }).find((candidate) => candidate.name === 'list_course_issues')!;
    // The toolset is typed with `never` parameters; its tools take their own.
    const listCourseIssues = tool as unknown as {
      execute: (
        callId: string,
        params: Record<string, unknown>,
      ) => Promise<{ details: { total: number; issues: Array<Record<string, unknown>> } }>;
    };
    const result = await listCourseIssues.execute('issues', { stageId: STAGE_ID });
    // The tool adds page, path and notes for the agent; what is wrong is the same.
    expect(result.details.total).toBe(listed.length);
    expect(
      result.details.issues
        .map((issue) =>
          [
            issue.kind,
            String(issue.scenePath).replace(/^\/scenes\//, ''),
            issue.actionId ?? '',
            issue.elementId ?? '',
          ].join('|'),
        )
        .sort(),
    ).toEqual(described(listed).map((line) => line.replace(/\|(?:local-audio-unchecked)?$/, '')));
  });

  it("reads through the request owner's store", async () => {
    await listIssues();
    expect(mocks.storeOwner).toHaveBeenCalledWith(expect.objectContaining({ ownerId: OWNER }));
    expect(mocks.fakeStore!.loadDocumentCalls).toEqual([STAGE_ID]);
    // The workspace settings are the requester's own, never forwarded to an account's.
    expect(mocks.mediaConnections).toEqual([['tts', OWNER, { forward: false }]]);
  });

  it('answers the plain 404 for every course the store hands over no document of', async () => {
    const missing = await call(GET, 'stage-absent');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('Not found');

    // The real store also answers nothing for a course it refuses (deleted, an
    // id no course can have); here, for one it does not hold.
    mocks.fakeStore!.docs.clear();
    const refused = await call(GET);
    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe('Not found');
  });

  it('answers 404 when server persistence is not configured', async () => {
    mocks.persistenceConfigured = false;
    expect((await call(GET)).status).toBe(404);
    expect(mocks.storeOwner).not.toHaveBeenCalled();
  });

  it('answers 500 with the owner headers when the document cannot be read', async () => {
    mocks.resolveRequestOwnerId.mockImplementation((_req, headers: Headers) => {
      // As a minting method does: the new owner must ride the error too.
      headers.append('Set-Cookie', 'openmaic_owner=minted; Path=/');
      return 'anon:new';
    });
    mocks.fakeStore!.store.loadDocument = async () => {
      throw new Error('connection reset');
    };
    const response = await call(GET);
    expect(response.status).toBe(500);
    expect(response.headers.getSetCookie()).toContain('openmaic_owner=minted; Path=/');
  });
});
