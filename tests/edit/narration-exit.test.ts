// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ActionsBar } from '@/components/edit/ActionsBar/ActionsBar';
import { commitCourseEdit, stampGeneratedAudio, stepCourseTimeline } from '@/lib/edit/course-edit';
import { useCourseTimeline } from '@/lib/edit/course-timeline';
import { createBlankQuizScene } from '@/lib/edit/scene-defaults';
import { discardPendingStageChanges, useStageStore } from '@/lib/store/stage';
import type { SpeechAction } from '@/lib/types/action';
import { FakeCourseRuntime } from '@/tests/helpers/fake-course-runtime';

let runtime: FakeCourseRuntime;
vi.mock('@/lib/document-store/store', () => ({ getDocumentStore: () => runtime }));
const generate = vi.hoisted(() => vi.fn(async () => 'new-audio'));

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/model-settings/use-model-settings', () => ({
  useModelCapabilities: () => ({ tts: { registryId: 'test' } }),
}));
vi.mock('@/lib/classroom/generation-permission', () => ({ useMayGenerateForStage: () => true }));
vi.mock('@/lib/audio/regenerate-speech-tts', () => ({
  resolveSpeechAudioId: (_order: number, action: { audioId?: string }) => action.audioId,
  resolveLegacySpeechAudioId: async () => undefined,
  audioExists: async (id: string) => id === 'old-audio' || id === 'new-audio',
  regenerateSpeechAudio: generate,
}));
vi.mock('@/lib/utils/stage-storage', () => ({
  saveStageDataIncremental: async () => ({ failedChanges: [] }),
  writeStageChangesForUnload: () => ({ sent: [], deferred: [], settled: Promise.resolve(true) }),
}));

let parent: HTMLElement;
let root: ReturnType<typeof createRoot>;
let field: HTMLTextAreaElement;
const speech = () => useStageStore.getState().scenes[0].actions?.[0];
const steps = () => useCourseTimeline.getState().lines.course?.past.length ?? 0;
const button = (name: string) =>
  parent.querySelector<HTMLButtonElement>(`[data-cue-card] button[aria-label="edit.tts.${name}"]`)!;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  runtime = new FakeCourseRuntime();
  vi.stubGlobal('fetch', runtime.fetch);
  generate.mockClear();
  parent = document.body.appendChild(document.createElement('div'));
  root = createRoot(parent);
  const scene = createBlankQuizScene('course', 'Quiz', 1);
  scene.actions = [{ id: 'line', type: 'speech', text: 'Old', audioId: 'old-audio' }];
  useStageStore.setState({
    stage: { id: 'course', name: 'Demo', createdAt: 1, updatedAt: 1 },
    scenes: [scene],
    currentSceneId: scene.id,
  });
  await act(async () => root.render(createElement(ActionsBar, { sceneId: scene.id })));
  field = parent.querySelector<HTMLTextAreaElement>('[data-cue-card] textarea')!;
  field.focus();
});

afterEach(async () => {
  await act(async () => root.unmount());
  discardPendingStageChanges('course');
  discardPendingStageChanges('other');
  useCourseTimeline.getState().clearCourse('course');
  parent.remove();
  vi.unstubAllGlobals();
});

async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it.each(['beforeunload', 'pagehide'])('commits the focused line once on %s', async (event) => {
  await type('New');
  await type('New line');
  expect(document.activeElement).toBe(field);
  await act(async () => {
    window.dispatchEvent(new Event(event));
  });
  expect(speech()).toMatchObject({ text: 'New line', audioInvalidated: true });
  expect(speech()).not.toHaveProperty('audioId');
  expect(steps()).toBe(1);
});

it('keeps the audio and adds no undo step when typing returns to the original wording', async () => {
  await type('Old!');
  await type('Old');
  await act(async () => field.blur());
  expect(speech()).toMatchObject({ text: 'Old', audioId: 'old-audio' });
  expect(button('preview').disabled).toBe(false);
  expect(steps()).toBe(0);
});

it('updates playback after editing, undoing and regenerating one line', async () => {
  await type('New');
  await act(async () => field.blur());
  expect(button('preview').disabled).toBe(true);
  expect(button('regenerate').disabled).toBe(false);
  await act(async () => stepCourseTimeline('undo'));
  expect(speech()).toMatchObject({ text: 'Old', audioId: 'old-audio' });
  expect(button('preview').disabled).toBe(false);
  await act(async () => stepCourseTimeline('redo'));
  expect(button('preview').disabled).toBe(true);
  await act(async () => button('regenerate').click());
  expect(speech()).toMatchObject({ text: 'New', audioId: 'new-audio' });
  expect(button('preview').disabled).toBe(false);
  expect(button('regenerate').disabled).toBe(false);
});

async function switchDuringGeneration(all = false) {
  const {
    stage,
    scenes: [scene],
  } = useStageStore.getState();
  const original = {
    ...scene,
    actions: [...scene.actions!, { ...scene.actions![0], id: 'second' }],
  };
  runtime.seed(stage!, [original]);
  const clip = Promise.withResolvers<string>();
  generate.mockReturnValueOnce(clip.promise);
  await act(async () => {
    commitCourseEdit({}, () => useStageStore.setState({ scenes: [original] }));
  });
  await act(async () => {
    const trigger = all
      ? parent.querySelector<HTMLButtonElement>('[data-testid="edit-voice-all"]')!
      : button('regenerate');
    trigger.click();
  });
  expect(generate).toHaveBeenCalledOnce();
  // A copy can have the very same scene and action ids.
  await act(async () => {
    useStageStore.setState({
      stage: { ...stage!, id: 'other' },
      scenes: [{ ...original, stageId: 'other' }],
    });
  });
  return { original, finish: () => act(async () => clip.resolve('new-audio')) };
}

it.each(['regenerate', 'voice all'])(
  'saves the pending clip to its own course after a switch via %s',
  async (mode) => {
    const { original, finish } = await switchDuringGeneration(mode === 'voice all');
    await finish();
    expect(runtime.scene('course', original.id)?.actions).toMatchObject([
      { id: 'line', audioId: 'new-audio' },
      { id: 'second', audioId: 'old-audio' },
    ]);
    expect(speech()).toMatchObject({ audioId: 'old-audio' });
    expect(generate).toHaveBeenCalledOnce();
    await act(async () => {
      useStageStore.setState({ stage: runtime.stage('course'), scenes: runtime.scenes('course') });
    });
    expect(steps()).toBe(1);
    await act(async () => stepCourseTimeline('undo'));
    expect(speech()).toMatchObject({ audioId: 'new-audio' });
  },
);

it.each(['edited', 'deleted', 'revoiced'])(
  'leaves a line %s after the switch alone',
  async (change) => {
    const { original, finish } = await switchDuringGeneration();
    const actions =
      change === 'deleted'
        ? []
        : [
            {
              id: 'line',
              type: 'speech' as const,
              text: change === 'edited' ? 'Updated' : 'Old',
              audioId: change === 'revoiced' ? 'newer' : 'old-audio',
            },
          ];
    runtime.putScene('course', { ...original, actions });
    await finish();
    expect(speech()).toMatchObject({ audioId: 'old-audio' });
    expect(runtime.edits).toHaveLength(0);
  },
);

it('keeps both clips when two lines are ready together after a switch', async () => {
  const { stage, scenes } = useStageStore.getState();
  const [line] = scenes[0].actions as SpeechAction[];
  const scene = { ...scenes[0], actions: [line, { ...line, id: 'second' }] };
  runtime.seed(stage!, [scene]);
  useStageStore.setState({ stage: { ...stage!, id: 'other' } });
  await Promise.all(
    scene.actions.map((source) =>
      stampGeneratedAudio('course', scene.id, source, `new-${source.id}`),
    ),
  );
  expect(runtime.scene('course', scene.id)?.actions).toMatchObject([
    { id: 'line', audioId: 'new-line' },
    { id: 'second', audioId: 'new-second' },
  ]);
});
