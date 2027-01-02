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
import { projectOverview, readStudyBoard, readStudyFile } from '@/lib/server/pbl-v3/study-service';
import type { OwnerPrincipal } from '@/lib/server/identity';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
const project = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
const owner = { ownerId: 'owner-a' } as OwnerPrincipal;
const entrance = () => projectOverview(owner, 'course', 'scene');
beforeEach(() => {
  vi.clearAllMocks();
  mocks.find.mockResolvedValue(null);
  mocks.scene.mockResolvedValue({ content: { type: 'pbl', projectV3: project.ref } });
  mocks.resolve.mockResolvedValue(project);
});
it('reads authorized project metadata without creating a study or touching a sandbox', async () => {
  expect(await entrance()).toMatchObject({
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
  const returned = await entrance();
  expect(returned.journey).toBeUndefined();
  expect(returned).toMatchObject({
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
  expect(await entrance()).toMatchObject({
    started: true,
    journey: 'four-stage',
  });
});
it('rejects a missing or inaccessible project instead of showing a fake entrance', async () => {
  mocks.scene.mockResolvedValue(null);
  await expect(entrance()).rejects.toMatchObject({ code: 'PBL_NOT_FOUND' });
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(mocks.sandbox).not.toHaveBeenCalled();
});

it('reads a completed public file from its final snapshot without sandbox credentials or restoration', async () => {
  mocks.get.mockResolvedValue({ id: 'completed-study', project, state: { status: 'completed' } });
  mocks.query
    .mockResolvedValueOnce({ rows: [{ files: { 'PLAN.md': 'The approved final plan.' } }] })
    .mockResolvedValueOnce({ rows: [] });
  expect(await readStudyFile(owner, 'completed-study', 'PLAN.md')).toMatchObject({
    text: 'The approved final plan.',
    changes: [],
  });
  expect(mocks.get).toHaveBeenCalledWith('completed-study', 'owner-a');
  expect(mocks.sandbox).not.toHaveBeenCalled();
  vi.clearAllMocks();
  await expect(readStudyFile(owner, 'completed-study', 'rubric/answers.md')).rejects.toMatchObject({
    code: 'SANDBOX_INVALID_REQUEST',
  });
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.sandbox).not.toHaveBeenCalled();
});

it('checks the study owner before reading a board frame, independently of the sandbox', async () => {
  const row = { id: 'study' };
  mocks.get.mockResolvedValue(row);
  const frame = { whiteboard: null, lastSeq: null, pages: [] };
  mocks.board.mockResolvedValue({ explainBoard: frame });
  const readBoard = (seq: number) => readStudyBoard(owner, 'study', 'board', seq);
  expect(await readBoard(-1)).toEqual(frame);
  expect(mocks.get).toHaveBeenCalledWith('study', 'owner-a');
  expect(mocks.board).toHaveBeenCalledWith(row, [], { sessionId: 'board', seq: null });
  mocks.get.mockRejectedValueOnce(new Error('inaccessible'));
  await expect(readBoard(0)).rejects.toThrow('inaccessible');
  expect(mocks.board).toHaveBeenCalledTimes(1);
  expect(mocks.sandbox).not.toHaveBeenCalled();
});
