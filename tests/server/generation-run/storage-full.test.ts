/**
 * A run whose material images do not fit the owner's asset pool, inside
 * `executeGenerationRun`: the run pauses at the analysis with the quota code,
 * and the image that did fit is released. Pure unit coverage, like
 * `narration-degrade.test.ts`: the run store and the document are fakes, and
 * the asset pool is a stub that refuses the second image.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunStepServices } from '@/lib/server/generation/run/services';
import type { ClaimedRun, StepCommit, StoredRun } from '@/lib/server/generation/run/store';
import type { SceneOutline } from '@/lib/types/generation';
import type { Stage } from '@/lib/types/stage';

const mocks = vi.hoisted(() => ({ store: vi.fn() }));

vi.mock('@/lib/server/store-generated-asset', async (original) => ({
  ...(await original<typeof import('@/lib/server/store-generated-asset')>()),
  storeGeneratedAsset: mocks.store,
}));

const fakeState = vi.hoisted(() => ({
  run: null as StoredRun | null,
  steps: new Map<string, unknown>(),
  commits: [] as StepCommit[],
}));

vi.mock('@/lib/server/generation/run/store', () => ({
  commitGenerationRun: async (_lease: unknown, change: StepCommit) => {
    fakeState.commits.push(change);
    if (change.step) fakeState.steps.set(change.step.id, change.step.output);
    const patch = change.patch;
    if (patch) {
      fakeState.run = {
        ...fakeState.run!,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.step !== undefined ? { step: patch.step } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
      };
    }
    return fakeState.run!;
  },
  commitGenerationRunIn: async (_tx: unknown, _lease: unknown, change: StepCommit) => {
    fakeState.commits.push(change);
    return fakeState.run!;
  },
  currentOwnerOf: async (ownerId: string) => ownerId,
  fenceGenerationRunWriteIn: async () => {},
  hasMediaWorkIn: async () => false,
  isGenerationRunLeaseLostError: () => false,
  finishMediaOnlyRun: async () => fakeState.run!,
  readGenerationRunMedia: async () => new Map(),
  readGenerationRunSteps: async () => new Map(fakeState.steps),
  refuseGenerationRunExecution: async () => 'paused',
}));

vi.mock('@/lib/server/generation/run/document', () => ({
  createRunCourse: vi.fn(),
  appendRunScene: vi.fn(),
  completeRunCourse: vi.fn(),
  isRunCourseDeleted: async () => false,
  loadRunCourse: async () => null,
  mutateRunScene: async () => {},
  touchRunCourseIn: async () => {},
  RunCourseDeletedError: class extends Error {},
}));

vi.mock('@/lib/server/generation/run/hook-events', () => ({
  reportCommittedRunEvents: () => {},
}));

import { executeGenerationRun } from '@/lib/server/generation/run/engine';

const OUTLINES: SceneOutline[] = [
  { id: 'o1', type: 'slide', title: 'Intro', description: 'Why', keyPoints: ['a'], order: 1 },
];
const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const image = (id: string) => ({
  id,
  pageNumber: 2,
  description: `Image ${id}`,
  width: 640,
  height: 480,
  visionPriority: 1,
  bytes: IMAGE_BYTES,
  mimeType: 'image/png',
});

/** A run that names a material and has not analysed it yet. */
function claimWithMaterial(): ClaimedRun {
  const stage: Stage = {
    id: 'stage-1',
    name: 'Test Course',
    description: '',
    style: 'professional',
    createdAt: 1,
    updatedAt: 1,
    interactiveMode: false,
    taskEngineMode: false,
    languageDirective: 'English',
    agentIds: [],
    generatedAgentConfigs: [],
  };
  fakeState.steps = new Map<string, unknown>([
    ['research', null],
    ['outline', { outlines: OUTLINES, languageDirective: 'English', taskEngineMode: false }],
    [
      'agents',
      {
        agents: { agents: [], agentIds: [], generatedAgentConfigs: [] },
        stage,
      },
    ],
  ]);
  fakeState.commits = [];
  fakeState.run = {
    id: 'run-AAAAAAAAAAAAAAAA',
    ownerId: 'owner-1',
    state: 'preparing',
    step: null,
    seq: 1,
    input: {
      requirement: 'Teach',
      materialIds: ['mat-1'],
      interactive: false,
      taskEngine: false,
      agents: { mode: 'auto' },
      outlineReview: 'auto',
    },
    outline: null,
    agents: {
      agents: [],
      agentIds: [],
      generatedAgentConfigs: [],
    },
    stageId: null,
    progress: { scenesTotal: 1, scenesCompleted: 0 },
    error: null,
    narrationUnvoiced: 0,
    mediaSummary: null,
    mediaPending: false,
    leaseWorkerId: 'worker-1',
    leaseHeartbeatAt: Date.now(),
    leaseGeneration: 1,
    takeovers: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    run: fakeState.run,
    lease: { runId: fakeState.run.id, workerId: 'worker-1', generation: 1 },
    takeover: false,
  } as ClaimedRun;
}

function servicesWithTwoImages(): RunStepServices {
  return {
    materialsReady: vi.fn(async () => true),
    materialKinds: vi.fn(async () => []),
    analyzeMaterials: vi.fn(async () => ({
      text: 'material text',
      images: [image('img_1'), image('img_2')],
    })),
    research: vi.fn(),
    outline: vi.fn(),
    agentProfiles: vi.fn(),
    sceneContent: vi.fn(),
    sceneActions: vi.fn(),
    narrationTarget: vi.fn(),
    narrateClip: vi.fn(),
    releaseAssets: vi.fn(async () => {}),
    mediaConnections: vi.fn(async () => ({})),
    generateImage: vi.fn(),
    generateVideo: vi.fn(),
    parallelSceneConcurrency: () => 1,
    sleep: vi.fn(async () => {}),
  } as unknown as RunStepServices;
}

beforeEach(() => {
  fakeState.run = null;
  fakeState.steps = new Map();
  fakeState.commits = [];
  mocks.store.mockReset();
});

describe('material images that do not fit the asset pool', () => {
  it('pauses the run at the analysis with the quota code, and releases the image that fit', async () => {
    mocks.store
      .mockResolvedValueOnce({ status: 'stored', assetId: 'ast_1' })
      .mockResolvedValue({ status: 'refused', reason: 'storage-full' });
    const services = servicesWithTwoImages();

    const outcome = await executeGenerationRun(claimWithMaterial(), {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('paused');
    expect(mocks.store).toHaveBeenCalledTimes(2);
    const pause = fakeState.commits.find((commit) => commit.patch?.state === 'paused');
    // The pool, not the material. Before #2634 this was INTERNAL_ERROR, which
    // the preview worded as a material that could not be parsed.
    expect(pause?.patch).toMatchObject({
      state: 'paused',
      step: 'material-analysis',
      error: { step: 'material-analysis', errorCode: 'ASSET_QUOTA_EXCEEDED', statusCode: 507 },
    });
    // Nothing the analysis allocated is left holding the owner's quota.
    expect(services.releaseAssets).toHaveBeenCalledWith('owner-1', ['ast_1'], expect.anything());
    // The analysis did not complete, so a Retry runs it again.
    expect(fakeState.steps.has('material-analysis')).toBe(false);
  });
});
