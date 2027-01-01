import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { DocumentWriteRefusedError } from '@openmaic/storage';
import { OwnerRetiredError } from '@/lib/persistence/owner-merges';
import type { PPTImageElement, Slide, SlideContent } from '@openmaic/dsl';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import type { AppScene, GeneratedAgentConfig, PBLContent, Stage } from '@/lib/types/stage';
import type { DiscussionAction, SpeechAction } from '@/lib/types/action';
import { CREATE_REFUSED } from '@/lib/persistence/owner-bound-document-store';

import { createFakeDocumentStore } from './_fake-document-store';
import { FIXED_NOW, makeSlideScene } from './_stage-fixtures';

const mocks = vi.hoisted(() => ({
  persistenceConfigured: true,
  resolveRequestOwnerId: vi.fn(),
  fakeStore: null as ReturnType<typeof createFakeDocumentStore> | null,
  resolveStageAccess: vi.fn(),
  resolveOwnedAsset: vi.fn(),
  storeGeneratedAsset: vi.fn(),
  releasePending: vi.fn(),
  classroomsDir: '',
  resolveAgentsForOwner: vi.fn(),
  canonicalizeOwner: vi.fn(),
  saveCompletedClassroom: vi.fn(),
  actualSaveCompletedClassroom: null as null | ((...args: unknown[]) => Promise<unknown>),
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
  getOwnerScopedDocumentStore: async () => mocks.fakeStore!.store,
  getBackgroundDocumentStore: async () => mocks.fakeStore!.store,
}));

vi.mock('@/lib/server/stage-access', () => ({
  readStageAccessIncludingDeleted: async () => ({ ownerId: SOURCE_OWNER, deletedAt: null }),
  resolveStageAccess: (...args: unknown[]) => mocks.resolveStageAccess(...args),
}));

vi.mock('@/lib/persistence/resolve-server-asset', () => ({
  resolveOwnedAsset: (...args: unknown[]) => mocks.resolveOwnedAsset(...args),
}));

vi.mock('@/lib/server/store-generated-asset', () => ({
  storeGeneratedAsset: (...args: unknown[]) => mocks.storeGeneratedAsset(...args),
}));

vi.mock('@/lib/server/agents/registry', () => ({
  resolveAgentsForOwner: (...args: unknown[]) => mocks.resolveAgentsForOwner(...args),
  isUnknownAgentsError: (error: unknown) =>
    error instanceof Error && error.name === 'UnknownAgentsError',
}));

vi.mock('@/lib/persistence/owner-merges', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/persistence/owner-merges')>();
  return {
    ...actual,
    canonicalizeOwner: (...args: unknown[]) => mocks.canonicalizeOwner(...args),
  };
});

vi.mock('@/lib/server/classroom-persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/classroom-persistence')>();
  mocks.actualSaveCompletedClassroom = actual.saveCompletedClassroom as unknown as (
    ...args: unknown[]
  ) => Promise<unknown>;
  return {
    ...actual,
    saveCompletedClassroom: (...args: unknown[]) => mocks.saveCompletedClassroom(...args),
  };
});

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({
    assetStore: {
      releasePending: mocks.releasePending,
    },
    pool: {},
  }),
}));

vi.mock('@/lib/server/classroom-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/classroom-storage')>();
  return {
    ...actual,
    get CLASSROOMS_DIR() {
      return mocks.classroomsDir;
    },
  };
});

import {
  MAX_IN_FLIGHT_COPY_BYTES,
  POST,
  _resetCopyLimitsForTesting,
} from '@/app/api/stages/[id]/copy/route';

const SOURCE_STAGE_ID = 'stage-source-1';
const COPIER_OWNER = 'user:copier';
const SOURCE_OWNER = 'user:creator';

type NextInit = ConstructorParameters<typeof NextRequest>[1];

function callCopy(id = SOURCE_STAGE_ID, init: NextInit = {}) {
  const { headers, ...restInit } = init;
  const req = new NextRequest(`http://localhost/api/stages/${id}/copy`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'same-origin',
      'x-user-locale': 'en-US',
      ...((headers as Record<string, string>) ?? {}),
    },
    ...restInit,
  });
  return POST(req, { params: Promise.resolve({ id }) });
}

function slideElements(scene: AppScene): PPTImageElement[] {
  return ((scene.content as SlideContent).canvas.elements ?? []) as PPTImageElement[];
}

function makeImageElement(id: string, src: string): PPTImageElement {
  return {
    id,
    type: 'image',
    src,
    width: 100,
    height: 100,
    left: 0,
    top: 0,
    fixedRatio: true,
    rotate: 0,
  };
}

function createSourceDocument(stageId = SOURCE_STAGE_ID): AppDocument {
  const scene1 = makeSlideScene('scene-src-1', stageId, 1, 'Intro');
  scene1.multiAgent = {
    enabled: true,
    agentIds: ['agent-teacher-1', 'agent-student-1'],
    directorPrompt: 'Engage discussion',
  };
  const speech1: SpeechAction & { agentId?: string } = {
    id: 'act-speech-1',
    type: 'speech',
    text: 'Welcome to this lesson!',
    agentId: 'agent-teacher-1',
    audioId: 'ast_source_audio_1',
  };
  scene1.actions = [speech1];
  (scene1.content as SlideContent).canvas.elements.push(
    makeImageElement('el-img-1', 'ast_source_img_1'),
  );

  const scene2 = makeSlideScene('scene-src-2', stageId, 2, 'Deep Dive');
  const discussion2: DiscussionAction = {
    id: 'act-disc-2',
    type: 'discussion',
    topic: 'Questions?',
    agentId: 'agent-student-1',
  };
  scene2.actions = [discussion2];
  // Repeated reference to ast_source_img_1 to test deduplication
  (scene2.content as SlideContent).canvas.elements.push(
    makeImageElement('el-img-2', 'ast_source_img_1'),
  );
  // External media reference
  (scene2.content as SlideContent).canvas.elements.push(
    makeImageElement('el-img-ext', 'https://cdn.example.com/external-photo.png'),
  );

  const teacherConfig: GeneratedAgentConfig = {
    id: 'agent-teacher-1',
    name: 'Dr. Smith',
    role: 'teacher',
    persona: 'Professor',
    avatar: '👨‍🏫',
    color: '#3b82f6',
    priority: 1,
  };
  const studentConfig: GeneratedAgentConfig = {
    id: 'agent-student-1',
    name: 'Alice',
    role: 'student',
    persona: 'Student',
    avatar: '👩‍🎓',
    color: '#10b981',
    priority: 2,
  };

  return {
    stage: {
      id: stageId,
      name: 'Introduction to Physics',
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
      agentIds: ['agent-teacher-1', 'agent-student-1'],
      generatedAgentConfigs: [teacherConfig, studentConfig],
      videoManifest: {
        ast_source_video_1: { prompt: 'Wave animation' } as unknown as NonNullable<
          Stage['videoManifest']
        >[string],
      },
    },
    scenes: [scene1, scene2],
    outline: {
      outlines: [
        {
          id: 'scene-src-1',
          type: 'slide',
          title: 'Intro',
          order: 1,
          description: 'Intro',
          keyPoints: [],
        },
        {
          id: 'scene-src-2',
          type: 'slide',
          title: 'Deep Dive',
          order: 2,
          description: 'Deep dive',
          keyPoints: [],
        },
      ],
      requirement: 'Teach Physics',
      generationComplete: true,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    },
  };
}

let tempDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  _resetCopyLimitsForTesting();

  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openmaic-copy-test-'));
  mocks.classroomsDir = tempDir;

  mocks.persistenceConfigured = true;
  mocks.resolveRequestOwnerId.mockReturnValue(COPIER_OWNER);
  mocks.resolveAgentsForOwner.mockResolvedValue([]);
  mocks.canonicalizeOwner.mockImplementation(
    async (_queryable: unknown, ownerId: string) => ownerId,
  );
  mocks.saveCompletedClassroom.mockImplementation((...args: unknown[]) =>
    mocks.actualSaveCompletedClassroom!(...args),
  );

  mocks.fakeStore = createFakeDocumentStore();
  (
    mocks.fakeStore.store as unknown as { createDocument: (doc: AppDocument) => Promise<void> }
  ).createDocument = async (doc: AppDocument) => mocks.fakeStore!.store.saveDocument(doc);

  const sourceDoc = createSourceDocument(SOURCE_STAGE_ID);
  mocks.fakeStore.docs.set(SOURCE_STAGE_ID, sourceDoc);

  mocks.resolveStageAccess.mockResolvedValue({
    stageId: SOURCE_STAGE_ID,
    ownerId: SOURCE_OWNER,
    name: 'Introduction to Physics',
    isPublic: true,
    publishedAt: FIXED_NOW,
    generationComplete: true,
    source: 'document',
    deletedAt: null,
  });

  let assetCounter = 0;
  mocks.storeGeneratedAsset.mockImplementation(
    async (input: { bytes: Buffer; mimeType: string }) => {
      assetCounter += 1;
      return {
        status: 'allocated',
        assetId: `ast_copied_${assetCounter}`,
        byteLength: input.bytes.byteLength,
      };
    },
  );

  mocks.resolveOwnedAsset.mockImplementation(async (assetId: string) => {
    if (assetId.startsWith('ast_source_')) {
      return {
        status: 'resolved',
        buffer: Buffer.from(`bytes-of-${assetId}`),
        mimeType: assetId.includes('audio') ? 'audio/mpeg' : 'image/png',
      };
    }
    return { status: 'missing' };
  });

  mocks.releasePending.mockResolvedValue(undefined);
});

afterEach(async () => {
  (await import('@/lib/server/persistence-hooks/registry')).resetPersistenceHooksForTests();
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe('POST /api/stages/[id]/copy', () => {
  it('successfully copies a course with new IDs, rewritten references, and localized (copy) suffix', async () => {
    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);

    const data = (await res.json()) as { id: string };
    expect(data).toHaveProperty('id');
    const newStageId = data.id;
    expect(newStageId).toMatch(/^stage-/);
    expect(newStageId).not.toBe(SOURCE_STAGE_ID);

    // Verify stored document in copier's store
    const stored = mocks.fakeStore!.docs.get(newStageId);
    expect(stored).toBeDefined();
    expect(stored!.stage.name).toBe('Introduction to Physics (copy)');
    const outline = stored!.outline as { generationComplete?: boolean; outlines: { id: string }[] };
    expect(outline.generationComplete).toBe(true);

    // Verify agent IDs were minted fresh and consistently rewritten
    const newAgentIds = stored!.stage.agentIds!;
    expect(newAgentIds).toHaveLength(2);
    expect(newAgentIds).not.toContain('agent-teacher-1');
    expect(newAgentIds).not.toContain('agent-student-1');

    const teacherConfig = stored!.stage.generatedAgentConfigs!.find((c) => c.name === 'Dr. Smith')!;
    const studentConfig = stored!.stage.generatedAgentConfigs!.find((c) => c.name === 'Alice')!;
    expect(teacherConfig.id).toBe(newAgentIds[0]);
    expect(studentConfig.id).toBe(newAgentIds[1]);

    // Scene 1 agent references
    const newScene1 = stored!.scenes[0]!;
    expect(newScene1.stageId).toBe(newStageId);
    expect(newScene1.id).not.toBe('scene-src-1');
    expect(newScene1.multiAgent?.agentIds).toEqual([teacherConfig.id, studentConfig.id]);
    const speech1 = newScene1.actions![0] as SpeechAction & { agentId?: string };
    expect(speech1.agentId).toBe(teacherConfig.id);

    // Scene 2 agent references
    const newScene2 = stored!.scenes[1]!;
    expect(newScene2.stageId).toBe(newStageId);
    expect(newScene2.id).not.toBe('scene-src-2');
    const discussion2 = newScene2.actions![0] as DiscussionAction;
    expect(discussion2.agentId).toBe(studentConfig.id);

    // Outlines rewritten with new scene IDs
    expect(outline.outlines[0]!.id).toBe(newScene1.id);
    expect(outline.outlines[1]!.id).toBe(newScene2.id);
  });

  it('deduplicates repeated media references and copies them independently', async () => {
    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const { id: newStageId } = (await res.json()) as { id: string };

    const stored = mocks.fakeStore!.docs.get(newStageId)!;
    const scene1 = stored.scenes[0]!;
    const scene2 = stored.scenes[1]!;

    const img1Ref = slideElements(scene1)[0]!.src;
    const img2Ref = slideElements(scene2)[0]!.src;

    // Both scenes referenced ast_source_img_1; they must now point to the SAME new asset ID
    expect(img1Ref).toMatch(/^ast_copied_/);
    expect(img2Ref).toBe(img1Ref);

    // External media URL remained unchanged
    const extImgRef = slideElements(scene2)[1]!.src;
    expect(extImgRef).toBe('https://cdn.example.com/external-photo.png');

    // Speech audio was also copied and rewritten
    const speechAudio = (scene1.actions![0] as SpeechAction).audioId;
    expect(speechAudio).toMatch(/^ast_copied_/);
    expect(speechAudio).not.toBe('ast_source_audio_1');
  });

  it('copied course remains fully usable and intact after the original course is deleted', async () => {
    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const { id: newStageId } = (await res.json()) as { id: string };

    // Now delete the original course and its assets from the fake store
    mocks.fakeStore!.docs.delete(SOURCE_STAGE_ID);
    mocks.resolveStageAccess.mockResolvedValue(null);

    // The copied course is completely intact in the store
    const copied = mocks.fakeStore!.docs.get(newStageId);
    expect(copied).toBeDefined();
    expect(copied!.stage.id).toBe(newStageId);
    expect(copied!.scenes).toHaveLength(2);

    const img1Ref = slideElements(copied!.scenes[0]!)[0]!.src;
    expect(img1Ref).toMatch(/^ast_copied_/);
  });

  it.each(['disk', 'linked disk', 'relative', 'absolute'])(
    'copies legacy classroom media from %s',
    async (source) => {
      const origin = source === 'absolute' ? 'https://old.example' : '';
      if (source === 'linked disk') {
        mocks.classroomsDir = path.join(tempDir, 'linked');
        const storage = path.join(tempDir, 'storage');
        await fs.mkdir(storage);
        await fs.symlink(storage, mocks.classroomsDir, 'junction');
      } else if (source === 'relative') {
        mocks.classroomsDir = path.join(tempDir, 'missing');
      }
      if (source === 'disk' || source === 'linked disk') {
        const legacyCourseDir = path.join(mocks.classroomsDir, SOURCE_STAGE_ID);
        await fs.mkdir(path.join(legacyCourseDir, 'media'), { recursive: true });
        await fs.mkdir(path.join(legacyCourseDir, 'audio'), { recursive: true });
        await fs.writeFile(
          path.join(legacyCourseDir, 'media', 'chart.png'),
          Buffer.from('png-bytes'),
        );
        await fs.writeFile(
          path.join(legacyCourseDir, 'audio', 'voice.mp3'),
          Buffer.from('mp3-bytes'),
        );
      } else {
        const { configurePersistenceHooks, resetPersistenceHooksForTests } =
          await import('@/lib/server/persistence-hooks/registry');
        resetPersistenceHooksForTests();
        configurePersistenceHooks({
          name: 'host',
          courses: {
            async fetchMedia({ segments, destination }) {
              await fs.writeFile(destination, segments[0] === 'media' ? 'png-bytes' : 'mp3-bytes');
              return true;
            },
          },
        });
      }
      // Add legacy media references to source document
      const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
      slideElements(sourceDoc.scenes[0]!).push(
        makeImageElement(
          'legacy-img-el',
          `${origin}/api/classroom-media/${SOURCE_STAGE_ID}/media/chart.png`,
        ),
      );
      const legacySpeech: SpeechAction & { audioUrl?: string } = {
        id: 'legacy-speech-1',
        type: 'speech',
        text: 'Legacy speech',
        audioUrl: `${origin}/api/classroom-media/${SOURCE_STAGE_ID}/audio/voice.mp3`,
      };
      sourceDoc.scenes[0]!.actions!.push(legacySpeech);

      const res = await callCopy(SOURCE_STAGE_ID);
      expect(res.status).toBe(200);
      const { id: newStageId } = (await res.json()) as { id: string };

      const stored = mocks.fakeStore!.docs.get(newStageId)!;
      const scene1 = stored.scenes[0]!;

      const legacyEl = slideElements(scene1).find((el) => el.id === 'legacy-img-el')!;
      expect(legacyEl.src).toMatch(/^ast_copied_/);
      expect(legacyEl.src).not.toContain('/api/classroom-media/');

      const copiedSpeech = scene1.actions!.find(
        (a) => a.type === 'speech' && (a as SpeechAction).text === 'Legacy speech',
      ) as SpeechAction & { audioUrl?: string };
      expect(copiedSpeech.audioId).toMatch(/^ast_copied_/);
      expect(copiedSpeech.audioUrl).toBeUndefined();
    },
  );

  it('refuses courses containing PBL projects with a clear error', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    sourceDoc.scenes.push({
      id: 'scene-pbl-v3',
      stageId: SOURCE_STAGE_ID,
      title: 'PBL Project',
      order: 3,
      type: 'pbl',
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
      content: {
        type: 'pbl',
        projectV3: { id: 'greeting-python', version: '1.0.0' },
      } as unknown as PBLContent,
    });

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(409);

    const body = (await res.json()) as { errorCode: string; error: string };
    expect(body.errorCode).toBe('PBL_COPY_UNSUPPORTED');
    expect(body.error).toContain('PBL projects cannot be copied');
  });

  it('surfaces asset quota refusal as 507 and releases pending allocations', async () => {
    // First allocation succeeds
    mocks.storeGeneratedAsset.mockResolvedValueOnce({
      status: 'allocated',
      assetId: 'ast_copied_first',
    });
    // Second allocation is refused due to full quota
    mocks.storeGeneratedAsset.mockResolvedValueOnce({
      status: 'refused',
      reason: 'storage-full',
    });

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(507);

    const body = (await res.json()) as { errorCode: string };
    expect(body.errorCode).toBe('ASSET_QUOTA_EXCEEDED');
    expect(mocks.releasePending).toHaveBeenCalledWith(
      expect.objectContaining({ key: `owner:${COPIER_OWNER}` }),
      'ast_copied_first',
    );
  });

  it('surfaces course create quota refusal as 403 and releases pending allocations', async () => {
    (mocks.fakeStore!.store as unknown as { createDocument: () => Promise<void> }).createDocument =
      async () => {
        throw new DocumentWriteRefusedError(
          SOURCE_STAGE_ID,
          CREATE_REFUSED,
          'Course creation quota exceeded for your tier.',
        );
      };

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(403);

    const body = (await res.json()) as { errorCode: string; error: string };
    expect(body.errorCode).toBe('CREATE_REFUSED');
    expect(body.error).toContain('Course creation quota exceeded');
    expect(mocks.releasePending).toHaveBeenCalled();
  });

  it('refuses total media size exceeding 500 MiB with 413', async () => {
    // Return an asset whose buffer size exceeds 500 MiB
    mocks.resolveOwnedAsset.mockResolvedValueOnce({
      status: 'resolved',
      buffer: { byteLength: 501 * 1024 * 1024 } as Buffer,
      mimeType: 'image/png',
    });

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(413);

    const body = (await res.json()) as { errorCode: string; error: string };
    expect(body.errorCode).toBe('INVALID_REQUEST');
    expect(body.error).toContain('500MB');
  });

  it('counts each inline data URL against the 500 MiB cap without double-counting', async () => {
    const inlineDataUrl = `data:image/png;base64,${Buffer.alloc(600, 1).toString('base64')}`;
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    const slideCanvas = (sourceDoc.scenes[0]!.content as { type: 'slide'; canvas: Slide }).canvas;
    slideCanvas.elements.push({
      id: 'el-inline-img',
      type: 'image',
      src: inlineDataUrl,
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      fixedRatio: true,
      rotate: 0,
    });

    // Pool assets leave 1024 bytes of headroom: a single 600-byte data URL fits
    // once (total = 500 MiB - 424), whereas double-counting (1200 bytes) would 413.
    const almostFull = 500 * 1024 * 1024 - 1024;
    mocks.resolveOwnedAsset
      .mockResolvedValueOnce({
        status: 'resolved',
        buffer: { byteLength: almostFull } as Buffer,
        mimeType: 'image/png',
      })
      .mockResolvedValue({
        status: 'resolved',
        buffer: { byteLength: 0 } as Buffer,
        mimeType: 'image/png',
      });

    const okRes = await callCopy(SOURCE_STAGE_ID);
    expect(okRes.status).toBe(200);

    // Leaving only 100 bytes of headroom means the 600-byte inline data URL exceeds the cap.
    const tooFull = 500 * 1024 * 1024 - 100;
    mocks.resolveOwnedAsset
      .mockResolvedValueOnce({
        status: 'resolved',
        buffer: { byteLength: tooFull } as Buffer,
        mimeType: 'image/png',
      })
      .mockResolvedValue({
        status: 'resolved',
        buffer: { byteLength: 0 } as Buffer,
        mimeType: 'image/png',
      });

    const overRes = await callCopy(SOURCE_STAGE_ID);
    expect(overRes.status).toBe(413);
  });

  it('returns 404 when server persistence is not configured', async () => {
    mocks.persistenceConfigured = false;
    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(404);
  });

  it('returns 404 when source course is missing', async () => {
    mocks.resolveStageAccess.mockResolvedValue(null);
    const res = await callCopy('stage-missing');
    expect(res.status).toBe(404);
  });

  it('returns 404 when source course is tombstoned (deleted)', async () => {
    mocks.resolveStageAccess.mockResolvedValue({
      stageId: SOURCE_STAGE_ID,
      ownerId: SOURCE_OWNER,
      name: 'Deleted course',
      isPublic: false,
      publishedAt: null,
      generationComplete: true,
      source: 'document',
      deletedAt: new Date(),
    });

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(404);
  });

  it('refuses courses that are still generating with a distinct error code', async () => {
    mocks.resolveStageAccess.mockResolvedValue({
      stageId: SOURCE_STAGE_ID,
      ownerId: SOURCE_OWNER,
      name: 'Generating course',
      isPublic: true,
      publishedAt: null,
      generationComplete: false,
      source: 'document',
      deletedAt: null,
    });

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(409);
    expect((await res.json()).errorCode).toBe('COURSE_GENERATING');
  });

  it('preserves preset agent ids while remapping generated agents', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    sourceDoc.stage.agentIds = ['default-teacher', 'agent-teacher-1'];
    sourceDoc.scenes[0]!.multiAgent!.agentIds = ['default-teacher', 'agent-teacher-1'];
    (sourceDoc.scenes[1]!.actions![0] as DiscussionAction).agentId = 'default-teacher';

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const copied = mocks.fakeStore!.docs.get((await res.json()).id)!;
    expect(copied.stage.agentIds?.[0]).toBe('default-teacher');
    expect(copied.stage.agentIds?.[1]).not.toBe('agent-teacher-1');
    expect(copied.scenes[0]!.multiAgent?.agentIds?.[0]).toBe('default-teacher');
    expect((copied.scenes[1]!.actions![0] as DiscussionAction).agentId).toBe('default-teacher');
  });

  it('keeps an external legacy speech URL when it cannot be copied', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    const speech = sourceDoc.scenes[0]!.actions![0] as SpeechAction & { audioUrl?: string };
    speech.audioId = undefined;
    speech.audioUrl = 'https://cdn.example.com/narration.mp3';

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const copied = mocks.fakeStore!.docs.get((await res.json()).id)!;
    const copiedSpeech = copied.scenes[0]!.actions![0] as SpeechAction & { audioUrl?: string };
    expect(copiedSpeech.audioUrl).toBe('https://cdn.example.com/narration.mp3');
    expect(copiedSpeech.audioId).toBeUndefined();
  });

  it('prefers a copied audioId over an external legacy speech URL', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    const speech = sourceDoc.scenes[0]!.actions![0] as SpeechAction & { audioUrl?: string };
    speech.audioUrl = 'https://cdn.example.com/old-narration.mp3';

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const copied = mocks.fakeStore!.docs.get((await res.json()).id)!;
    const copiedSpeech = copied.scenes[0]!.actions![0] as SpeechAction & { audioUrl?: string };
    expect(copiedSpeech.audioId).toMatch(/^ast_copied_/);
    expect(copiedSpeech.audioUrl).toBeUndefined();
  });

  it('enforces one copy in flight per owner and returns 429', async () => {
    let finishFirst: () => void;
    const pausePromise = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });

    mocks.storeGeneratedAsset.mockImplementationOnce(async () => {
      await pausePromise;
      return { status: 'allocated', assetId: 'ast_test' };
    });

    // Start first copy (does not await completion)
    const firstPromise = callCopy(SOURCE_STAGE_ID);

    // Fire second copy immediately for same owner
    const secondRes = await callCopy(SOURCE_STAGE_ID);
    expect(secondRes.status).toBe(429);
    const body = (await secondRes.json()) as { errorCode: string };
    expect(body.errorCode).toBe('CONCURRENT_COPY_LIMIT');

    // Unblock first copy and let it finish
    finishFirst!();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
  });

  it('enforces rate limit per owner and returns 429 when exceeded', async () => {
    // Fire 10 copies successfully
    for (let i = 0; i < 10; i++) {
      const res = await callCopy(SOURCE_STAGE_ID);
      expect(res.status).toBe(200);
    }

    // 11th copy within the same window should be rate limited
    const res11 = await callCopy(SOURCE_STAGE_ID);
    expect(res11.status).toBe(429);
    const body = (await res11.json()) as { errorCode: string };
    expect(body.errorCode).toBe('RATE_LIMITED');
  });

  it('refuses cross-origin or non-JSON requests with 403', async () => {
    const resNoJson = await callCopy(SOURCE_STAGE_ID, {
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(resNoJson.status).toBe(403);

    const resCrossOrigin = await callCopy(SOURCE_STAGE_ID, {
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expect(resCrossOrigin.status).toBe(403);
  });

  it('truncates title appropriately when (copy) suffix would exceed 120 characters', async () => {
    const longName = 'A'.repeat(118);
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    sourceDoc.stage.name = longName;

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const { id: newStageId } = (await res.json()) as { id: string };

    const stored = mocks.fakeStore!.docs.get(newStageId)!;
    expect(stored.stage.name.length).toBeLessThanOrEqual(120);
    expect(stored.stage.name.endsWith(' (copy)')).toBe(true);
  });

  it('uses locale-specific suffix for different request languages', async () => {
    const resZh = await callCopy(SOURCE_STAGE_ID, {
      headers: { 'x-user-locale': 'zh-CN' },
    });
    expect(resZh.status).toBe(200);
    const { id: zhStageId } = (await resZh.json()) as { id: string };
    expect(mocks.fakeStore!.docs.get(zhStageId)!.stage.name).toBe(
      'Introduction to Physics （副本）',
    );

    const resJa = await callCopy(SOURCE_STAGE_ID, {
      headers: { 'x-user-locale': 'ja-JP' },
    });
    expect(resJa.status).toBe(200);
    const { id: jaStageId } = (await resJa.json()) as { id: string };
    expect(mocks.fakeStore!.docs.get(jaStageId)!.stage.name).toBe(
      'Introduction to Physics （コピー）',
    );
  });

  it('budgets anonymous copies by client identity instead of the mintable owner id', async () => {
    let minted = 0;
    mocks.resolveRequestOwnerId.mockImplementation(
      () => `anon:00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`,
    );

    for (let i = 0; i < 3; i++) {
      const res = await callCopy(SOURCE_STAGE_ID);
      expect(res.status).toBe(200);
    }

    const blocked = await callCopy(SOURCE_STAGE_ID);
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).errorCode).toBe('RATE_LIMITED');
  });

  it('applies the in-flight limit to anonymous clients across minted owner ids', async () => {
    let minted = 0;
    mocks.resolveRequestOwnerId.mockImplementation(
      () => `anon:00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`,
    );
    let finishFirst: () => void = () => undefined;
    const pausePromise = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    mocks.storeGeneratedAsset.mockImplementationOnce(async () => {
      await pausePromise;
      return { status: 'allocated', assetId: 'ast_test' };
    });

    const firstPromise = callCopy(SOURCE_STAGE_ID);
    const second = await callCopy(SOURCE_STAGE_ID);
    expect(second.status).toBe(429);
    expect((await second.json()).errorCode).toBe('CONCURRENT_COPY_LIMIT');

    finishFirst();
    expect((await firstPromise).status).toBe(200);
  });

  it('embeds preset-mode owner custom agents into the copied roster', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    delete sourceDoc.stage.generatedAgentConfigs;
    sourceDoc.stage.agentIds = ['default-2', 'custom-coach'];
    sourceDoc.scenes[0]!.multiAgent!.agentIds = ['default-2', 'custom-coach'];
    (sourceDoc.scenes[0]!.actions![0] as SpeechAction & { agentId?: string }).agentId = 'default-2';
    (sourceDoc.scenes[1]!.actions![0] as DiscussionAction).agentId = 'custom-coach';
    mocks.resolveAgentsForOwner.mockResolvedValue([
      {
        id: 'custom-coach',
        name: 'Coach',
        role: 'teacher',
        persona: 'Guide the class',
        avatar: '/avatars/coach.png',
        color: '#ff0000',
        allowedActions: [],
        priority: 5,
        createdAt: new Date(FIXED_NOW),
        updatedAt: new Date(FIXED_NOW),
        isDefault: false,
      },
    ]);

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    expect(mocks.resolveAgentsForOwner).toHaveBeenCalledWith(SOURCE_OWNER, ['custom-coach']);

    const copied = mocks.fakeStore!.docs.get((await res.json()).id)!;
    expect(copied.stage.agentIds?.[0]).toBe('default-2');
    const copiedCustomId = copied.stage.agentIds?.[1];
    expect(copiedCustomId).toMatch(/^agent-/);
    expect(copiedCustomId).not.toBe('custom-coach');
    expect(copied.stage.generatedAgentConfigs).toHaveLength(1);
    expect(copied.stage.generatedAgentConfigs?.[0]).toMatchObject({
      id: copiedCustomId,
      name: 'Coach',
      role: 'teacher',
      persona: 'Guide the class',
      avatar: '/avatars/coach.png',
      color: '#ff0000',
      priority: 5,
    });
    expect(copied.scenes[0]!.multiAgent?.agentIds).toEqual(['default-2', copiedCustomId]);
    expect((copied.scenes[0]!.actions![0] as SpeechAction & { agentId?: string }).agentId).toBe(
      'default-2',
    );
    expect((copied.scenes[1]!.actions![0] as DiscussionAction).agentId).toBe(copiedCustomId);
  });

  it('refuses preset-mode courses whose owner custom agent cannot be resolved', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    delete sourceDoc.stage.generatedAgentConfigs;
    sourceDoc.stage.agentIds = ['default-2', 'missing-agent'];
    mocks.resolveAgentsForOwner.mockRejectedValue(
      Object.assign(new Error('unknown agent'), { name: 'UnknownAgentsError' }),
    );

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(409);
    expect((await res.json()).errorCode).toBe('AGENT_UNAVAILABLE');
  });

  it('releases pending allocations under the post-claim owner', async () => {
    mocks.resolveRequestOwnerId.mockReturnValue('anon:00000000-0000-4000-8000-000000000001');
    mocks.canonicalizeOwner.mockResolvedValue('user:account');
    mocks.storeGeneratedAsset.mockResolvedValueOnce({
      status: 'allocated',
      assetId: 'ast_copied_first',
    });
    mocks.storeGeneratedAsset.mockResolvedValueOnce({
      status: 'refused',
      reason: 'storage-full',
    });

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(507);
    expect(mocks.releasePending).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'owner:user:account' }),
      'ast_copied_first',
    );
  });

  it('returns ownerWriteErrorResponse and releases allocations when the owner is retired mid-copy', async () => {
    const anonOwner = 'anon:00000000-0000-4000-8000-000000000002';
    mocks.resolveRequestOwnerId.mockReturnValue(anonOwner);
    mocks.canonicalizeOwner.mockResolvedValue('user:account');
    mocks.saveCompletedClassroom.mockRejectedValueOnce(new OwnerRetiredError(anonOwner));

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ code: 'OWNER_RETIRED' });
    // Preserves the OwnerPrincipal so host authorizeCreate is never bypassed via background store.
    expect(mocks.saveCompletedClassroom).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: anonOwner }),
      expect.objectContaining({ stage: expect.objectContaining({ name: expect.any(String) }) }),
    );
    expect(mocks.releasePending).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'owner:user:account' }),
      expect.stringMatching(/^ast_copied_/),
    );
  });

  it('skips asset-store lookups for generated media placeholders', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    slideElements(sourceDoc.scenes[0]!).push(makeImageElement('el-placeholder', 'gen_img_pending'));

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    expect(mocks.resolveOwnedAsset).not.toHaveBeenCalledWith(
      'gen_img_pending',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('bounds aggregate in-flight media bytes across different owners and returns 429', async () => {
    const firstChunkBytes = 300 * 1024 * 1024;
    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstInStore!: () => void;
    const firstEnteredStore = new Promise<void>((resolve) => {
      firstInStore = resolve;
    });

    const recordedCaps: Array<number | undefined> = [];
    let firstAssetServed = false;
    let testingSecondOwner = false;
    mocks.resolveOwnedAsset.mockImplementation(
      async (_ref: string, reader: { ownerId: string }, _conn: string, maxByteLength?: number) => {
        recordedCaps.push(maxByteLength);
        if (
          !firstAssetServed &&
          reader.ownerId === 'user:owner-a' &&
          maxByteLength === MAX_IN_FLIGHT_COPY_BYTES
        ) {
          firstAssetServed = true;
          return {
            status: 'resolved',
            buffer: { byteLength: firstChunkBytes } as Buffer,
            mimeType: 'video/mp4',
          };
        }
        if (testingSecondOwner) {
          return { status: 'too_large' };
        }
        return {
          status: 'resolved',
          buffer: Buffer.from('small-ok'),
          mimeType: 'image/png',
        };
      },
    );

    mocks.storeGeneratedAsset.mockImplementationOnce(async () => {
      firstInStore();
      await firstPaused;
      return { status: 'allocated', assetId: 'ast_first_big' };
    });

    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-a');
    const firstPromise = callCopy(SOURCE_STAGE_ID);
    await firstEnteredStore;

    testingSecondOwner = true;
    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-b');
    const second = await callCopy(SOURCE_STAGE_ID);
    testingSecondOwner = false;
    expect(second.status).toBe(429);
    expect((await second.json()).errorCode).toBe('CONCURRENT_COPY_LIMIT');
    expect(recordedCaps).toContain(MAX_IN_FLIGHT_COPY_BYTES - firstChunkBytes);

    releaseFirst();
    expect((await firstPromise).status).toBe(200);

    // After the first copy completes, the full aggregate budget is available again.
    mocks.resolveOwnedAsset.mockImplementationOnce(
      async (_ref: string, _reader: unknown, _conn: string, maxByteLength?: number) => {
        recordedCaps.push(maxByteLength);
        return {
          status: 'resolved',
          buffer: Buffer.from('small-ok'),
          mimeType: 'image/png',
        };
      },
    );
    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-b');
    const retryCapIndex = recordedCaps.length;
    const retry = await callCopy(SOURCE_STAGE_ID);
    expect(retry.status).toBe(200);
    expect(recordedCaps[retryCapIndex]).toBe(MAX_IN_FLIGHT_COPY_BYTES);
  });

  it('reserves aggregate capacity before awaiting resolveOwnedAsset and releases on exit', async () => {
    let releaseFirstResolve!: () => void;
    const firstResolvePaused = new Promise<void>((resolve) => {
      releaseFirstResolve = resolve;
    });
    let firstEnteredResolve!: () => void;
    const enteredResolve = new Promise<void>((resolve) => {
      firstEnteredResolve = resolve;
    });

    mocks.resolveOwnedAsset.mockImplementationOnce(async () => {
      firstEnteredResolve();
      await firstResolvePaused;
      return {
        status: 'resolved',
        buffer: Buffer.from('small-image'),
        mimeType: 'image/png',
      };
    });

    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-a');
    const firstPromise = callCopy(SOURCE_STAGE_ID);
    await enteredResolve;

    const callsBeforeSecond = mocks.resolveOwnedAsset.mock.calls.length;
    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-b');
    const second = await callCopy(SOURCE_STAGE_ID);
    expect(second.status).toBe(429);
    expect((await second.json()).errorCode).toBe('CONCURRENT_COPY_LIMIT');
    expect(mocks.resolveOwnedAsset.mock.calls.length).toBe(callsBeforeSecond);

    releaseFirstResolve();
    expect((await firstPromise).status).toBe(200);

    // After the first copy completes, the full aggregate budget is released.
    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-b');
    const retry = await callCopy(SOURCE_STAGE_ID);
    expect(retry.status).toBe(200);
  });

  it('releases aggregate in-flight media bytes when storing an asset is refused', async () => {
    const recordedCaps: Array<number | undefined> = [];
    mocks.resolveOwnedAsset.mockImplementationOnce(
      async (_ref: string, _reader: unknown, _conn: string, maxByteLength?: number) => {
        recordedCaps.push(maxByteLength);
        return {
          status: 'resolved',
          buffer: { byteLength: MAX_IN_FLIGHT_COPY_BYTES } as Buffer,
          mimeType: 'video/mp4',
        };
      },
    );
    mocks.storeGeneratedAsset.mockResolvedValueOnce({
      status: 'refused',
      reason: 'storage-full',
    });

    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-a');
    const failed = await callCopy(SOURCE_STAGE_ID);
    expect(failed.status).toBe(507);

    mocks.resolveOwnedAsset.mockImplementationOnce(
      async (_ref: string, _reader: unknown, _conn: string, maxByteLength?: number) => {
        recordedCaps.push(maxByteLength);
        return {
          status: 'resolved',
          buffer: Buffer.from('after-refusal'),
          mimeType: 'image/png',
        };
      },
    );
    mocks.resolveRequestOwnerId.mockReturnValueOnce('user:owner-b');
    const next = await callCopy(SOURCE_STAGE_ID);
    expect(next.status).toBe(200);
    expect(recordedCaps[1]).toBe(MAX_IN_FLIGHT_COPY_BYTES);
  });

  it('remaps scene outlineId with the same scene ID map as outlines', async () => {
    const sourceDoc = mocks.fakeStore!.docs.get(SOURCE_STAGE_ID)!;
    sourceDoc.scenes[0]!.outlineId = sourceDoc.scenes[0]!.id;

    const res = await callCopy(SOURCE_STAGE_ID);
    expect(res.status).toBe(200);
    const copied = mocks.fakeStore!.docs.get((await res.json()).id)!;
    const copiedSceneId = copied.scenes[0]!.id;
    expect(copiedSceneId).not.toBe(sourceDoc.scenes[0]!.id);
    expect(copied.scenes[0]!.outlineId).toBe(copiedSceneId);
    expect((copied.outline as { outlines?: Array<{ id: string }> })?.outlines?.[0]?.id).toBe(
      copiedSceneId,
    );
  });
});
