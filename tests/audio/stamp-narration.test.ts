import { describe, expect, it } from 'vitest';

import { stampNarrationOntoScene } from '@/lib/audio/stamp-narration';
import type { Scene } from '@/lib/types/stage';

function page(title: string, body: string, actions: Scene['actions']): Scene {
  return {
    id: 'scene-1',
    stageId: 'stage-1',
    order: 1,
    title,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: { id: 'canvas-1', elements: [{ id: 'el-1', type: 'text', content: body }] },
    },
    actions,
  } as Scene;
}

describe('stampNarrationOntoScene', () => {
  it('stamps audio onto a matching speech line and keeps newer page content', () => {
    const live = page('User title', 'user body', [
      { id: 'speech-1', type: 'speech', text: 'Hello there' },
    ]);
    const synthesized = page('Intro', 'original body', [
      {
        id: 'speech-1',
        type: 'speech',
        text: 'Hello there',
        audioId: 'tts-new',
      },
    ]);

    const merged = stampNarrationOntoScene(live, synthesized);

    expect(merged.title).toBe('User title');
    expect(
      (merged.content as { canvas: { elements: Array<{ content: string }> } }).canvas.elements[0]
        ?.content,
    ).toBe('user body');
    expect(merged.actions?.[0]).toMatchObject({
      id: 'speech-1',
      text: 'Hello there',
      audioId: 'tts-new',
    });
  });

  it('does not stamp audio onto a speech line whose text has moved on', () => {
    const live = page('User title', 'user body', [
      { id: 'speech-1', type: 'speech', text: 'Rewritten line' },
    ]);
    const synthesized = page('Intro', 'original body', [
      { id: 'speech-1', type: 'speech', text: 'Hello there', audioId: 'tts-old' },
    ]);

    expect(stampNarrationOntoScene(live, synthesized).actions?.[0]).toEqual({
      id: 'speech-1',
      type: 'speech',
      text: 'Rewritten line',
    });
  });
});
