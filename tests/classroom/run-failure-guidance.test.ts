// @vitest-environment jsdom

/**
 * The classroom of a course a paused run produced: the run's failure
 * (`useRunCourse().failure`) reaches the stage as the provider quota guidance
 * only while the pending scene card is the scene the run stopped at. A scene
 * the run went on past keeps the generic failure text.
 */

import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { viewFromSnapshot } from '@/lib/generation-run-client/reducer';
import type { RunView } from '@/lib/generation-run-client/types';
import { useStageStore } from '@/lib/store/stage';
import type { SceneOutline } from '@/lib/types/generation';
import { outline, snapshot } from '../generation-run-client/fixtures';

const run = vi.hoisted(() => ({
  view: null as RunView | null,
  status: 'live',
  refusalCode: undefined as string | undefined,
  refresh: vi.fn(),
  /** The outlines not produced yet: the first is the pending scene card. */
  generatingOutlines: [] as SceneOutline[],
  stageProps: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      // The last one is a sentence of the host's own.
      ['errors.UNAUTHENTICATED', 'hostErrors:INVALID_CREDENTIAL'].includes(key)
        ? key
        : (options?.defaultValue ?? key),
  }),
}));
vi.mock('@/components/stage', () => ({
  Stage: (props: Record<string, unknown>) => {
    run.stageProps = props;
    return createElement('div', { 'data-testid': 'stage' });
  },
}));
vi.mock('@/lib/hooks/use-theme', () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/lib/contexts/media-stage-context', () => ({
  MediaStageProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/lib/audio/use-narration-adoption', () => ({ useNarrationAdoption: () => {} }));
vi.mock('@/lib/classroom/use-classroom-session', () => {
  const session = { mayGenerate: true, refreshOwnership: () => {} };
  return { useClassroomSession: () => session };
});
vi.mock('@/lib/classroom/load-classroom', () => ({
  defaultClassroomLoadDeps: {},
  runClassroomLoad: async (deps: { classroomId: string; setLoading: (value: boolean) => void }) => {
    const { useStageStore } = await import('@/lib/store/stage');
    useStageStore.setState({
      stage: { id: deps.classroomId, name: 'Paused course', createdAt: 1, updatedAt: 1 },
      outlineProducer: 'server-job',
      outlineProducerRef: run.view!.runId,
      outlines: [outline(1), outline(2), outline(3), outline(4)],
      generatingOutlines: run.generatingOutlines,
    });
    deps.setLoading(false);
    return { outcome: 'ready' };
  },
}));
vi.mock('@/lib/generation-run-client/use-generation-run', () => ({
  useGenerationRun: (runId: string | null) => ({
    view: runId ? run.view : null,
    status: runId ? run.status : 'idle',
    refusalCode: run.refusalCode,
    refresh: run.refresh,
  }),
}));
vi.mock('@/lib/model-settings/use-model-settings', () => ({
  useModelCapabilities: () => ({}),
}));
vi.mock('@/lib/workbench/stage-freshness', () => ({
  fetchStageManifest: async () => ({ status: 'ok', manifest: { scenes: [] } }),
  fetchScenesByIds: async () => [],
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  useStageStore.setState(useStageStore.getInitialState());
  run.view = null;
  run.status = 'live';
  run.generatingOutlines = [];
  run.stageProps = null;
});

/** Paused at scene 3 (outline o4) on the provider's quota. */
function pausedRun(patch: Partial<NonNullable<RunView['error']>> = {}): RunView {
  return viewFromSnapshot(
    snapshot({
      state: 'paused',
      stageId: 'stage-paused',
      outline: {
        outlines: [outline(1), outline(2), outline(3), outline(4)],
        languageDirective: 'en',
        taskEngineMode: false,
        revision: 1,
      },
      error: {
        step: 'scene:3:actions',
        message: 'insufficient balance',
        errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
        ...patch,
      },
    }),
  );
}

async function renderClassroom() {
  const { ClassroomSurface } = await import('@/components/classroom/ClassroomSurface');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = async () => {
    await act(async () => {
      root.render(
        createElement(ClassroomSurface, { classroomId: 'stage-paused', variant: 'page' }),
      );
    });
  };
  await render();
  expect(run.stageProps).not.toBeNull();
  return { rerender: render };
}

describe('a paused run’s failure, in its classroom', () => {
  it('gives the pending card of the scene the run stopped at the quota guidance', async () => {
    run.view = pausedRun();
    run.generatingOutlines = [outline(4)];
    await renderClassroom();

    expect(run.stageProps?.generationFailureMessage).toBe('errors.PROVIDER_QUOTA_EXHAUSTED');
  });

  it('shows the adapter’s recovery instruction on the paused scene', async () => {
    const message = 'Review your connected account at https://chatgpt.com/settings/usage.';
    run.view = pausedRun({ message, errorCode: 'PROVIDER_ACTION_REQUIRED', statusCode: 429 });
    run.generatingOutlines = [outline(4)];
    await renderClassroom();
    expect(run.stageProps?.generationFailureMessage).toBe(message);
  });

  it('keeps the generic text on a scene the run went on past', async () => {
    // Scene 1 (o2) failed earlier and was skipped: its card is the pending one.
    run.view = pausedRun();
    run.view.skippedScenes = { 1: 'invalid response' };
    run.generatingOutlines = [outline(2), outline(4)];
    await renderClassroom();

    expect(run.stageProps?.generationFailureMessage).toBeUndefined();
    expect(useStageStore.getState().failedOutlines.map((o) => o.id)).toEqual(['o2', 'o4']);

    // The same run's guidance follows the pending card once the earlier scene is filled.
    await act(async () => useStageStore.setState({ generatingOutlines: [outline(4)] }));
    expect(run.stageProps?.generationFailureMessage).toBe('errors.PROVIDER_QUOTA_EXHAUSTED');
  });

  it('uses the loaded course outlines when the run has no outline snapshot', async () => {
    run.view = pausedRun();
    run.view.outline = null;
    run.generatingOutlines = [outline(4)];
    await renderClassroom();

    expect(run.stageProps?.generationFailureMessage).toBe('errors.PROVIDER_QUOTA_EXHAUSTED');
  });

  it.each<[string, Partial<NonNullable<RunView['error']>>]>([
    ['a stop outside the scenes', { step: 'agents' }],
  ])('gives the stage nothing for %s', async (_case, patch) => {
    run.view = pausedRun(patch);
    run.generatingOutlines = [outline(4)];
    await renderClassroom();

    expect(run.stageProps?.generationFailureMessage).toBeUndefined();
  });

  it('clears the guidance once the run proceeds', async () => {
    run.view = pausedRun();
    run.generatingOutlines = [outline(4)];
    const view = await renderClassroom();
    expect(run.stageProps?.generationFailureMessage).toBe('errors.PROVIDER_QUOTA_EXHAUSTED');

    run.view = { ...run.view, state: 'generating', error: null };
    await view.rerender();
    expect(run.stageProps?.generationFailureMessage).toBeUndefined();
  });

  it.each<[string, Partial<NonNullable<RunView['error']>>, string]>([
    [
      're-clone guidance',
      { errorCode: 'QWEN_VC_RECLONE_REQUIRED', message: 'QWEN_VC_RECLONE_REQUIRED' },
      'generation.qwenCloneNewGenerationHint',
    ],
    [
      'provider quota guidance',
      { errorCode: 'PROVIDER_QUOTA_EXHAUSTED', message: 'insufficient balance' },
      'errors.PROVIDER_QUOTA_EXHAUSTED',
    ],
    [
      'provider action message',
      { errorCode: 'PROVIDER_ACTION_REQUIRED', message: 'Review your account usage.' },
      'Review your account usage.',
    ],
    [
      'speech failure fallback',
      { errorCode: 'INTERNAL_ERROR', message: 'narration failed' },
      'generation.speechFailed',
    ],
  ])(
    'surfaces %s when paused at narration on the matching pending card',
    async (_label, patch, expected) => {
      run.view = pausedRun({ step: 'scene:3:narration', ...patch });
      run.generatingOutlines = [outline(4)];
      const view = await renderClassroom();
      expect(run.stageProps?.generationFailureMessage).toBe(expected);

      // Earlier skipped card keeps generic text.
      run.view = { ...run.view, skippedScenes: { 1: 'invalid response' } };
      await act(async () =>
        useStageStore.setState({ generatingOutlines: [outline(2), outline(4)] }),
      );
      expect(run.stageProps?.generationFailureMessage).toBeUndefined();

      // Returning to the paused narration card restores guidance.
      await act(async () => useStageStore.setState({ generatingOutlines: [outline(4)] }));
      expect(run.stageProps?.generationFailureMessage).toBe(expected);

      // Resuming clears guidance.
      run.view = { ...run.view, state: 'generating', error: null };
      await view.rerender();
      expect(run.stageProps?.generationFailureMessage).toBeUndefined();
    },
  );
});

describe('a course still being generated when the sign-in ends', () => {
  it.each([
    ['UNAUTHENTICATED', 'errors.UNAUTHENTICATED'],
    ['INVALID_CREDENTIAL', 'hostErrors:INVALID_CREDENTIAL'],
  ])('says so on the next page (%s), and follows the run again on Retry', async (code, said) => {
    run.view = { ...pausedRun(), state: 'generating', error: null };
    run.generatingOutlines = [outline(2), outline(3)];
    const { rerender } = await renderClassroom();
    expect(useStageStore.getState().failedOutlines).toEqual([]);

    run.status = 'signed-out';
    run.refusalCode = code;
    await rerender();
    expect(run.stageProps?.generationFailureMessage).toBe(said);
    expect(useStageStore.getState().failedOutlines.map((o) => o.id)).toEqual(['o2']);
    run.refresh.mockClear();
    await (run.stageProps?.onRetryOutline as (id: string) => Promise<void>)('o2');
    expect(run.refresh).toHaveBeenCalledOnce();

    run.status = 'live';
    await rerender();
    expect(run.stageProps?.generationFailureMessage).toBeUndefined();
    expect(useStageStore.getState().failedOutlines).toEqual([]);
  });
});
