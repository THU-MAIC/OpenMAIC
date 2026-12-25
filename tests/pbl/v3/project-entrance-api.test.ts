import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/courses/access', () => ({
  authorizeCourseRead: async () => ({ owned: true }),
}));
const mocks = vi.hoisted(() => ({
  find: vi.fn(),
  get: vi.fn(),
  board: vi.fn(),
  query: vi.fn(),
  scene: vi.fn(),
  resolve: vi.fn(),
  sandbox: vi.fn(),
}));
vi.mock('@/lib/server/sandbox/http', () => ({
  sandboxPrincipalResponse: (_r: Request, fn: (p: unknown) => unknown) =>
    fn({ ownerId: 'owner-a' }),
}));
vi.mock('@/lib/server/sandbox/service', () => ({ SandboxService: { forOwner: mocks.sandbox } }));
vi.mock('@/lib/server/pbl-v3/whiteboard', () => ({ studyExplainBoard: mocks.board }));
vi.mock('@/lib/server/pbl-v3/store', () => ({
  LearningStore: {
    open: async () => ({ findForScene: mocks.find, get: mocks.get, pool: { query: mocks.query } }),
  },
}));
vi.mock('@/lib/server/pbl-v3/project-resolver', () => ({ resolveProject: mocks.resolve }));
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getOwnerScopedDocumentStore: async () => ({ getScene: mocks.scene }),
}));
vi.mock('@/lib/server/pbl-v3/runtime', () => ({
  digest: () => 'a'.repeat(64),
  projectFor: (row: { project: unknown }) => row.project,
}));
import { GET } from '@/app/api/pbl/v3/route';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
const project = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
const request = () =>
  new Request('http://localhost/api/pbl/v3?project=1&stageId=course&sceneId=scene');
beforeEach(() => {
  vi.clearAllMocks();
  mocks.find.mockResolvedValue(null);
  mocks.scene.mockResolvedValue({ content: { type: 'pbl', projectV3: project.ref } });
  mocks.resolve.mockResolvedValue(project);
});
it('reads authorized project metadata without creating a study or touching a sandbox', async () => {
  const response = await GET(request());
  expect(await response.json()).toMatchObject({
    hero: { title: project.definition.title, milestoneCount: 2 },
    started: false,
    journey: 'four-stage',
  });
  expect(mocks.find).toHaveBeenCalledWith('owner-a', 'course', 'scene', 'owner-a');
  expect(mocks.scene).toHaveBeenCalledWith('course', 'scene');
  expect(mocks.resolve).toHaveBeenCalledWith('owner-a', 'course', project.ref, undefined, 'scene');
  expect(mocks.sandbox).not.toHaveBeenCalled();
});
it('uses the retained study project after scene edits and never renews its environment', async () => {
  mocks.find.mockResolvedValue({ project, id: 'completed-study', state: { status: 'completed' } });
  const entrance = await (await GET(request())).json();
  expect(entrance).not.toHaveProperty('journey');
  expect(entrance).toMatchObject({
    started: true,
    studyId: 'completed-study',
    reportAvailable: true,
  });
  expect(mocks.scene).not.toHaveBeenCalled();
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(mocks.sandbox).not.toHaveBeenCalled();
});
it('keeps the four-stage cast when returning to an existing marked study', async () => {
  mocks.find.mockResolvedValue({
    project,
    id: 'study',
    state: { status: 'running', journey: 'four-stage' },
  });
  expect(await (await GET(request())).json()).toMatchObject({
    started: true,
    journey: 'four-stage',
  });
});
it('rejects a missing or inaccessible project instead of showing a fake entrance', async () => {
  mocks.scene.mockResolvedValue(null);
  await expect(GET(request())).rejects.toMatchObject({ code: 'PBL_NOT_FOUND' });
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(mocks.sandbox).not.toHaveBeenCalled();
});

it('reads a completed public file from its final snapshot without sandbox credentials or restoration', async () => {
  mocks.get.mockResolvedValue({ id: 'completed-study', project, state: { status: 'completed' } });
  mocks.query
    .mockResolvedValueOnce({ rows: [{ files: { 'PLAN.md': 'The approved final plan.' } }] })
    .mockResolvedValueOnce({ rows: [] });
  const response = await GET(
    new Request('http://localhost/api/pbl/v3?id=completed-study&file=PLAN.md'),
  );
  expect(await response.json()).toMatchObject({ text: 'The approved final plan.', changes: [] });
  expect(mocks.get).toHaveBeenCalledWith('completed-study', 'owner-a');
  expect(mocks.sandbox).not.toHaveBeenCalled();
  vi.clearAllMocks();
  await expect(
    GET(new Request('http://localhost/api/pbl/v3?id=completed-study&file=rubric/answers.md')),
  ).rejects.toMatchObject({ code: 'SANDBOX_INVALID_REQUEST' });
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.sandbox).not.toHaveBeenCalled();
});

it('checks the study owner and cursor before reading a board frame, independently of the sandbox', async () => {
  const row = { id: 'study' };
  mocks.get.mockResolvedValue(row);
  const frame = { whiteboard: null, lastSeq: null, pages: [] };
  mocks.board.mockResolvedValue({ explainBoard: frame });
  const boardRequest = (seq: string) =>
    new Request('http://localhost/api/pbl/v3?id=study&boardSession=board&seq=' + seq);
  await expect(GET(boardRequest('1.5'))).rejects.toMatchObject({ code: 'SANDBOX_INVALID_REQUEST' });
  expect(mocks.get).not.toHaveBeenCalled();
  const res = await GET(boardRequest('-1'));
  expect(await res.json()).toEqual(frame);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(mocks.get).toHaveBeenCalledWith('study', 'owner-a');
  expect(mocks.board).toHaveBeenCalledWith(row, [], { sessionId: 'board', seq: null });
  mocks.get.mockRejectedValueOnce(new Error('inaccessible'));
  await expect(GET(boardRequest('0'))).rejects.toThrow('inaccessible');
  expect(mocks.board).toHaveBeenCalledTimes(1);
  expect(mocks.sandbox).not.toHaveBeenCalled();
});
