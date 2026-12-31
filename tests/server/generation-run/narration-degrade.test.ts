/**
 * Pure unit coverage for `narrateScene` degradation inside `executeGenerationRun`:
 * ordinary TTS failures (after normal retries / missing-clone fallback) leave the
 * speech action unvoiced, increment `narrationUnvoiced`, and continue the run;
 * actionable errors and control errors still release allocated clips and stop.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AudioProviderError, TTSVoiceUnavailableError } from '@/lib/audio/provider-error';
import { QwenVoiceCloneError } from '@/lib/audio/qwen-voice-clone';
import type { RunStepServices } from '@/lib/server/generation/run/services';
import type { ClaimedRun, StepCommit, StoredRun } from '@/lib/server/generation/run/store';
import type { SceneOutline } from '@/lib/types/generation';
import type { Scene, Stage } from '@/lib/types/stage';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { ProviderQuotaExhaustedError } from '@/lib/server/provider-quota';

class FakeLeaseLostError extends Error {
  constructor() {
    super('lease lost');
    this.name = 'GenerationRunLeaseLostError';
  }
}

const fakeState = vi.hoisted(() => {
  class HoistedCourseDeletedError extends Error {
    constructor(readonly stageId: string) {
      super('deleted');
      this.name = 'RunCourseDeletedError';
    }
  }
  return {
    run: null as StoredRun | null,
    steps: new Map<string, unknown>(),
    commits: [] as StepCommit[],
    savedScenes: [] as Scene[],
    FakeCourseDeletedError: HoistedCourseDeletedError,
  };
});

function applyFakeCommit(change: StepCommit): StoredRun {
  fakeState.commits.push(change);
  if (change.step) fakeState.steps.set(change.step.id, change.step.output);
  for (const extra of change.steps ?? []) fakeState.steps.set(extra.id, extra.output);
  const current = fakeState.run!;
  const patch = change.patch;
  if (patch) {
    fakeState.run = {
      ...current,
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.step !== undefined ? { step: patch.step } : {}),
      ...(patch.stageId !== undefined ? { stageId: patch.stageId } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.narrationUnvoiced
        ? { narrationUnvoiced: current.narrationUnvoiced + patch.narrationUnvoiced }
        : {}),
      progress: {
        scenesTotal: patch.scenesTotal ?? current.progress.scenesTotal,
        scenesCompleted: patch.scenesCompleted ?? current.progress.scenesCompleted,
      },
    };
  }
  return fakeState.run!;
}

vi.mock('@/lib/server/generation/run/store', () => ({
  commitGenerationRun: async (_lease: unknown, change: StepCommit) => applyFakeCommit(change),
  commitGenerationRunIn: async (_tx: unknown, _lease: unknown, change: StepCommit) =>
    applyFakeCommit(change),
  currentOwnerOf: async (ownerId: string) => ownerId,
  fenceGenerationRunWriteIn: async () => {},
  hasMediaWorkIn: async () => false,
  isGenerationRunLeaseLostError: (error: unknown) =>
    error instanceof Error && error.name === 'GenerationRunLeaseLostError',
  finishMediaOnlyRun: async () => fakeState.run!,
  readGenerationRunMedia: async () => new Map(),
  readGenerationRunSteps: async () => new Map(fakeState.steps),
  refuseGenerationRunExecution: async () => 'paused',
}));

vi.mock('@/lib/server/generation/run/document', () => ({
  createRunCourse: async (input: {
    firstScene: Scene;
    inTransaction: (tx: unknown) => Promise<void>;
  }) => {
    await input.inTransaction({});
    fakeState.savedScenes.push(input.firstScene);
  },
  appendRunScene: async (input: {
    scene: Scene;
    inTransaction: (tx: unknown) => Promise<void>;
  }) => {
    await input.inTransaction({});
    fakeState.savedScenes.push(input.scene);
  },
  completeRunCourse: async (input: { commit: (tx: unknown) => Promise<void> }) => {
    await input.commit({});
  },
  isRunCourseDeleted: async () => false,
  loadRunCourse: async () => null,
  mutateRunScene: async () => {},
  touchRunCourseIn: async () => {},
  RunCourseDeletedError: fakeState.FakeCourseDeletedError,
}));

vi.mock('@/lib/server/generation/run/hook-events', () => ({
  reportCommittedRunEvents: () => {},
}));

import { executeGenerationRun } from '@/lib/server/generation/run/engine';

const OUTLINES: SceneOutline[] = [
  { id: 'o1', type: 'slide', title: 'Intro', description: 'Why', keyPoints: ['a'], order: 1 },
  { id: 'o2', type: 'slide', title: 'Body', description: 'How', keyPoints: ['b'], order: 2 },
];

function makeScene(outline: SceneOutline, speechIds: string[]): Scene {
  return {
    id: `scene-${outline.id}`,
    stageId: 'stage-1',
    type: 'slide',
    title: outline.title,
    order: outline.order,
    content: {
      type: 'slide',
      canvas: {
        id: `slide-${outline.id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#fff',
          themeColors: ['#000'],
          fontColor: '#000',
          fontName: 'Arial',
        },
        elements: [],
      },
    },
    actions: speechIds.map((id) => ({ id, type: 'speech', text: `Line ${id}` })),
  } as Scene;
}

function seedRun(options?: {
  boundVoice?: { providerId: string; voiceId: string };
  preference?: { providerId: string; voiceId: string };
}): ClaimedRun {
  const teacher = {
    id: 'gen-teacher',
    name: 'Ada',
    role: 'teacher' as const,
    persona: 'Patient.',
    avatar: '/avatars/teacher.png',
    color: '#3b82f6',
    priority: 10,
    ...(options?.boundVoice ? { voiceConfig: options.boundVoice } : {}),
  };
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
    agentIds: [teacher.id],
    generatedAgentConfigs: [teacher],
  };

  fakeState.steps = new Map<string, unknown>([
    ['research', null],
    ['outline', { outlines: OUTLINES, languageDirective: 'English', taskEngineMode: false }],
    [
      'agents',
      {
        agents: {
          agents: [
            { id: teacher.id, name: teacher.name, role: teacher.role, persona: teacher.persona },
          ],
          agentIds: [teacher.id],
          generatedAgentConfigs: [teacher],
        },
        stage,
      },
    ],
    ['scene:0:content', {}],
    ['scene:0:actions', { scene: makeScene(OUTLINES[0]!, ['s1-a', 's1-b']), previousSpeeches: [] }],
    ['scene:1:content', {}],
    ['scene:1:actions', { scene: makeScene(OUTLINES[1]!, ['s2-a']), previousSpeeches: [] }],
  ]);
  fakeState.commits = [];
  fakeState.savedScenes = [];
  fakeState.run = {
    id: 'run-AAAAAAAAAAAAAAAA',
    ownerId: 'owner-1',
    state: 'generating',
    step: null,
    seq: 1,
    input: {
      requirement: 'Teach',
      materialIds: [],
      interactive: false,
      taskEngine: false,
      agents: { mode: 'auto' },
      outlineReview: 'auto',
      ...(options?.preference ? { voice: options.preference } : {}),
    },
    outline: {
      outlines: OUTLINES,
      languageDirective: 'English',
      taskEngineMode: false,
      revision: 1,
    },
    agents: {
      agents: [
        { id: teacher.id, name: teacher.name, role: teacher.role, persona: teacher.persona },
      ],
      agentIds: [teacher.id],
      generatedAgentConfigs: [teacher],
    },
    stageId: null,
    progress: { scenesTotal: 2, scenesCompleted: 0 },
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
  };
}

function makeServices(overrides: Partial<RunStepServices> = {}): RunStepServices {
  let assetCounter = 0;
  return {
    analyzeMaterials: vi.fn(),
    research: vi.fn(),
    outline: vi.fn(),
    agentProfiles: vi.fn(),
    sceneContent: vi.fn(),
    sceneActions: vi.fn(),
    narrationTarget: vi.fn(async () => ({
      providerId: 'openai-tts',
      connection: {
        providerId: 'openai-tts',
        managed: true,
        userEndpoint: false,
        origin: 'configuration',
      },
    })),
    narrateClip: vi.fn(async () => `asset-${++assetCounter}`),
    releaseAssets: vi.fn(async () => {}),
    mediaConnections: vi.fn(async () => ({})),
    generateImage: vi.fn(),
    generateVideo: vi.fn(),
    parallelSceneConcurrency: () => 1,
    sleep: vi.fn(async () => {}),
    ...overrides,
  } as RunStepServices;
}

function speechActionsOf(scene: Scene) {
  return (scene.actions ?? []).filter((action) => action.type === 'speech');
}

beforeEach(() => {
  fakeState.run = null;
  fakeState.steps = new Map();
  fakeState.commits = [];
  fakeState.savedScenes = [];
});

describe('narrateScene degradation in executeGenerationRun', () => {
  it('retries an ordinary TTS failure, degrades that clip to unvoiced, and completes the run', async () => {
    const claim = seedRun();
    let clip1Attempts = 0;
    const services = makeServices({
      narrateClip: vi.fn(async (_owner, input) => {
        if (input.audioId.endsWith('s1-a')) {
          clip1Attempts += 1;
          throw new QwenVoiceCloneError('QWEN_VC_TIMEOUT', 504);
        }
        return `asset-${input.audioId}`;
      }),
    });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('completed');
    expect(clip1Attempts).toBe(3); // FIRST_SCENE_MAX_RETRIES (2) + initial attempt
    expect(services.releaseAssets).not.toHaveBeenCalled();
    expect(fakeState.run?.narrationUnvoiced).toBe(1);
    expect(fakeState.run?.progress).toEqual({ scenesTotal: 2, scenesCompleted: 2 });

    const [scene0, scene1] = fakeState.savedScenes;
    const scene0Speeches = speechActionsOf(scene0!);
    expect(scene0Speeches[0]).not.toHaveProperty('audioId');
    expect(scene0Speeches[1]).toMatchObject({ audioId: 'asset-tts_s1_s1-b' });
    expect(speechActionsOf(scene1!)[0]).toMatchObject({ audioId: 'asset-tts_s2_s2-a' });
  });

  it('degrades non-retryable 400 TTS failures across all scenes without pausing', async () => {
    const claim = seedRun();
    const narrateClip = vi.fn(async () => {
      throw Object.assign(new Error('bad request'), { httpStatus: 400 });
    });
    const services = makeServices({ narrateClip });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('completed');
    expect(narrateClip).toHaveBeenCalledTimes(3);
    expect(services.releaseAssets).not.toHaveBeenCalled();
    expect(fakeState.run?.narrationUnvoiced).toBe(3);
    for (const scene of fakeState.savedScenes) {
      for (const speech of speechActionsOf(scene)) {
        expect(speech).not.toHaveProperty('audioId');
      }
    }
  });

  it.each([
    ['QWEN_VC_RECLONE_REQUIRED', new QwenVoiceCloneError('QWEN_VC_RECLONE_REQUIRED', 409)],
    ['EXAMPLE_RECREATE', new AudioProviderError('EXAMPLE_RECREATE', 409, 'voice-incompatible')],
    ['PROVIDER_QUOTA_EXHAUSTED', new ProviderQuotaExhaustedError('Example', 'no credit')],
    [
      'PROVIDER_ACTION_REQUIRED',
      new ProviderActionRequiredError('Sign in again', {
        statusCode: 401,
        reason: 'reauth-required',
      }),
    ],
  ])('pauses and releases allocated clips on actionable failure %s', async (errorCode, error) => {
    const claim = seedRun();
    const narrateClip = vi.fn(async (_owner: string, input: { audioId: string }) => {
      if (input.audioId.endsWith('s1-b')) throw error;
      return 'asset-clip-1';
    });
    const services = makeServices({ narrateClip });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('paused');
    expect(narrateClip).toHaveBeenCalledTimes(2);
    expect(services.releaseAssets).toHaveBeenCalledTimes(1);
    expect(services.releaseAssets).toHaveBeenCalledWith(
      'owner-1',
      ['asset-clip-1'],
      expect.anything(),
    );
    expect(fakeState.run?.error).toMatchObject({
      step: 'scene:0:narration',
      errorCode,
    });
    expect(fakeState.savedScenes).toEqual([]);
  });

  it('tries fallback voice for a missing clone, then degrades if fallback hits an ordinary failure', async () => {
    const preference = { providerId: 'minimax-tts' as const, voiceId: 'studio-narrator' };
    const claim = seedRun({ boundVoice: preference, preference });
    const voices: string[] = [];
    const services = makeServices({
      narrationTarget: vi.fn(async () => ({
        providerId: 'minimax-tts' as const,
        connection: {
          providerId: 'minimax-tts',
          managed: false,
          userEndpoint: true,
          origin: 'configuration' as const,
          apiKey: 'test-key',
        },
      })),
      narrateClip: vi.fn(async (_owner, input) => {
        voices.push(input.voice);
        if (input.voice === preference.voiceId) throw new TTSVoiceUnavailableError();
        throw Object.assign(new Error('fallback down'), { httpStatus: 500 });
      }),
    });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('completed');
    expect(voices).toContain(preference.voiceId);
    expect(voices).toContain('female-yujie');
    expect(fakeState.run?.narrationUnvoiced).toBe(3);
  });

  it('interrupts and releases allocated clips on lease loss instead of degrading', async () => {
    const claim = seedRun();
    const services = makeServices({
      narrateClip: vi.fn(async (_owner, input) => {
        if (input.audioId.endsWith('s1-b')) throw new FakeLeaseLostError();
        return 'asset-clip-1';
      }),
    });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('interrupted');
    expect(services.releaseAssets).toHaveBeenCalledTimes(1);
    expect(services.releaseAssets).toHaveBeenCalledWith(
      'owner-1',
      ['asset-clip-1'],
      expect.anything(),
    );
  });

  it('counts skipped speech actions as narrationUnvoiced when no server TTS target is available', async () => {
    const claim = seedRun();
    const narrateClip = vi.fn();
    const services = makeServices({
      narrationTarget: vi.fn(async () => null),
      narrateClip,
    });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('completed');
    expect(narrateClip).not.toHaveBeenCalled();
    expect(fakeState.run?.narrationUnvoiced).toBe(3);

    const sceneCommits = fakeState.commits.filter((commit) =>
      commit.step?.id.endsWith(':narration'),
    );
    expect(sceneCommits.map((commit) => commit.patch?.narrationUnvoiced)).toEqual([2, 1]);
    for (const scene of fakeState.savedScenes) {
      for (const speech of speechActionsOf(scene)) {
        expect(speech).not.toHaveProperty('audioId');
      }
    }
  });

  it('counts only non-blank unvoiced speech actions when no server TTS target is available', async () => {
    const claim = seedRun();
    const scene0 = makeScene(OUTLINES[0]!, []);
    scene0.actions = [
      { id: 's1-voiced', type: 'speech', text: 'Already voiced', audioId: 'asset-existing' },
      { id: 's1-blank', type: 'speech', text: '   ' },
      { id: 's1-missing', type: 'speech', text: 'Needs audio' },
    ];
    const scene1 = makeScene(OUTLINES[1]!, []);
    scene1.actions = [{ id: 's2-voiced', type: 'speech', text: 'Has audio', audioId: 'asset-2' }];
    fakeState.steps.set('scene:0:actions', { scene: scene0, previousSpeeches: [] });
    fakeState.steps.set('scene:1:actions', { scene: scene1, previousSpeeches: [] });

    const services = makeServices({
      narrationTarget: vi.fn(async () => null),
      narrateClip: vi.fn(),
    });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('completed');
    expect(fakeState.run?.narrationUnvoiced).toBe(1);

    const sceneCommits = fakeState.commits.filter((commit) =>
      commit.step?.id.endsWith(':narration'),
    );
    expect(sceneCommits[0]?.patch?.narrationUnvoiced).toBe(1);
    expect(sceneCommits[1]?.patch).not.toHaveProperty('narrationUnvoiced');
  });

  it('does not count skipped speech actions as narrationUnvoiced when browser-native TTS is selected', async () => {
    const claim = seedRun();
    const narrateClip = vi.fn();
    const isBrowserNativeNarration = vi.fn(async () => true);
    const services = makeServices({
      narrationTarget: vi.fn(async () => null),
      isBrowserNativeNarration,
      narrateClip,
    });

    const outcome = await executeGenerationRun(claim, {
      services,
      signal: new AbortController().signal,
    });

    expect(outcome).toBe('completed');
    expect(isBrowserNativeNarration).toHaveBeenCalledTimes(2);
    expect(narrateClip).not.toHaveBeenCalled();
    expect(fakeState.run?.narrationUnvoiced).toBe(0);

    const sceneCommits = fakeState.commits.filter((commit) =>
      commit.step?.id.endsWith(':narration'),
    );
    for (const commit of sceneCommits) {
      expect(commit.patch).not.toHaveProperty('narrationUnvoiced');
    }
  });
});
