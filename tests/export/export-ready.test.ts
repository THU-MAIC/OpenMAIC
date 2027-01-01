import { describe, expect, it } from 'vitest';
import { hasPlaybackMedia, isExportReady } from '@/lib/export/export-ready';
import type { Scene } from '@/lib/types/stage';

describe('isExportReady', () => {
  const ready = { scenes: [{}], generatingOutlines: [], failedOutlines: [] };

  it('waits until every page is there and all media is done or has failed', () => {
    expect(isExportReady(ready, { a: { status: 'done' }, b: { status: 'failed' } })).toBe(true);
  });

  it.each([
    ['no scenes', { ...ready, scenes: [] }, {}],
    ['an outline is generating', { ...ready, generatingOutlines: [{}] }, {}],
    ['an outline failed', { ...ready, failedOutlines: [{}] }, {}],
    ['media is pending', ready, { image: { status: 'pending' } }],
    ['media is generating', ready, { video: { status: 'generating' } }],
  ])('is not there when %s', (_case, course, media) => {
    expect(isExportReady(course, media)).toBe(false);
  });
});

describe('hasPlaybackMedia', () => {
  const scene = (actions: object[], elements: object[] = []) =>
    [{ actions, content: { type: 'slide', canvas: { elements } } }] as unknown as Scene[];

  it('is true for narration with audio, or a video on a slide', () => {
    expect(hasPlaybackMedia(scene([{ type: 'speech', text: 'a', audioId: 'x' }]))).toBe(true);
    expect(hasPlaybackMedia(scene([{ type: 'speech', text: 'a', audioUrl: '/x' }]))).toBe(true);
    expect(hasPlaybackMedia(scene([], [{ type: 'video' }]))).toBe(true);
  });

  it('is false without either', () => {
    expect(hasPlaybackMedia(scene([{ type: 'speech', text: 'a' }], [{ type: 'image' }]))).toBe(
      false,
    );
    expect(hasPlaybackMedia([{ content: { type: 'quiz' } }] as unknown as Scene[])).toBe(false);
  });
});
