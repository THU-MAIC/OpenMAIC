// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ActionsBar } from '@/components/edit/ActionsBar/ActionsBar';
import { useCourseTimeline } from '@/lib/edit/course-timeline';
import { createBlankQuizScene } from '@/lib/edit/scene-defaults';
import { discardPendingStageChanges, useStageStore } from '@/lib/store/stage';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/model-settings/use-model-settings', () => ({ useModelCapabilities: () => ({}) }));

it('puts focused narration edits in the course as one undo step before unload', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const parent = document.body.appendChild(document.createElement('div'));
  const root = createRoot(parent);
  const scene = createBlankQuizScene('course', 'Quiz', 1);
  scene.actions = [{ id: 'line', type: 'speech', text: 'Old', audioId: 'old-audio' }];
  useStageStore.setState({
    stage: { id: 'course', name: 'Demo', createdAt: 1, updatedAt: 1 },
    scenes: [scene],
    currentSceneId: scene.id,
  });
  try {
    await act(async () => root.render(createElement(ActionsBar, { sceneId: scene.id })));
    const field = parent.querySelector<HTMLTextAreaElement>('[data-cue-card] textarea')!;
    field.focus();
    for (const text of ['New', 'New line']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          field,
          text,
        );
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    expect(document.activeElement).toBe(field);
    const speech = useStageStore.getState().scenes[0].actions?.[0];
    expect(speech).toMatchObject({ text: 'New line', audioInvalidated: true });
    expect(speech).not.toHaveProperty('audioId');
    expect(useCourseTimeline.getState().lines.course.past).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    discardPendingStageChanges('course');
    parent.remove();
    vi.unstubAllGlobals();
  }
});
