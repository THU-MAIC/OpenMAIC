import { describe, expect, it, vi } from 'vitest';
import type { Scene } from '@/lib/types/stage';
import { compileVideoTimeline, emitHyperframes } from '@/lib/video-export';
import { sourceDeps, type VideoSource } from '@/lib/video-export-app/source';

/**
 * Guards the elementId → mediaRef bridge in the app-side compiler deps.
 *
 * A `play_video` action targets a slide element by its `.id` (e.g. `video_abc`),
 * but generated-media records are keyed by the element's media ref (`gen_vid_…`).
 * Without the bridge, `assets.media()` / `timing.videoDurationMs()` miss for every
 * generated video, which cascades to a dropped clip in the export (regression the
 * user reported as missing video elements). These tests load packaged media
 * and run the real factory.
 */
const stage = { id: 'stage', name: 'Course' };
function slide(element: unknown, actions: unknown[] = [], id = 'one') {
  return {
    id,
    title: id,
    type: 'slide',
    order: 0,
    content: { type: 'slide', canvas: { elements: [element] } },
    actions,
  } as unknown as Scene;
}
function deps(
  scenes: Scene[],
  files: Record<string, string>,
  probes: Parameters<typeof sourceDeps<Blob>>[2] = {},
) {
  const media = Object.fromEntries(
    Object.entries(files).map(([path, mime]) => [path, { path, mime, kind: mime.split('/')[0] }]),
  );
  return sourceDeps(
    { stage, scenes, media, interactive: {} } as VideoSource,
    async (path, type) => new Blob([path], { type }),
    {
      audioProbe: async () => 2500,
      videoProbe: async () => 2000,
      ...probes,
    },
  );
}
const say = (audioId?: string, audioUrl?: string) => ({
  id: 'say',
  type: 'speech' as const,
  text: 'Hello',
  audioId,
  audioUrl,
});
const play = () => ({ id: 'play', type: 'play_video' as const, elementId: 'video' });

describe('sourceDeps narration', () => {
  it('plans only speech in action order even when the first slide sound refers to later narration', async () => {
    const actions = [say('a'), { ...say('b'), id: 'second' }];
    const scene = slide({ type: 'audio', src: 'b' }, actions);
    const input = await deps(
      [scene],
      { b: 'audio/mpeg', other: 'audio/mpeg', a: 'audio/mpeg' },
      { audioProbe: async (blob) => ((await blob.text()) === 'a' ? 1250 : 4750) },
    );
    const ir = compileVideoTimeline({ stage, scenes: [scene] }, input);
    expect(ir.scenes[0].narration.map((n) => [n.audio?.assetId, n.startMs, n.durationMs])).toEqual([
      ['a', 0, 1250],
      ['b', 1250, 4750],
    ]);
    expect(input.assets.audio(actions[1])).toMatchObject({ present: true, durationMs: 4750 });
  });
  it('uses a packaged legacy URL for a dangling id and prefers a present id', async () => {
    const url = 'https://example.org/voice.mp3';
    const input = await deps([], { [url]: 'audio/mpeg', voice: 'audio/wav' });
    expect(input.assets.audio(say('gone', url))).toMatchObject({
      id: url,
      format: 'mpeg',
      present: true,
      durationMs: 2500,
    });
    expect(input.timing.audioDurationMs(say('gone', url))).toBe(2500);
    expect(input.assets.audio(say('voice', url))?.id).toBe('voice');
  });
  it('leaves a missing URL unbound and reports a missing narration id in the plan', async () => {
    const action = say('gone', '/missing');
    const scene = slide({ type: 'text' }, [action]);
    const input = await deps([scene], {});
    expect(input.assets.audio(say(undefined, '/missing'))).toBeNull();
    expect(input.timing.audioDurationMs(action)).toBeNull();
    const ir = compileVideoTimeline({ stage, scenes: [scene] }, input);
    expect(ir.assets.entries).toContainEqual(
      expect.objectContaining({ assetId: 'gone', kind: 'audio', present: false }),
    );
    expect(ir.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'skipped-media', actionId: 'say' }),
    );
  });
});
describe('sourceDeps video', () => {
  it.each([
    { mediaRef: 'gen_vid_1' },
    { src: 'gen_vid_1' },
    { src: '/clip.mp4', mediaRef: 'stale' },
  ])('resolves %o to the packaged clip', async (element) => {
    const key = element.src ?? element.mediaRef!;
    const scene = slide({ id: 'video', type: 'video', ...element }, [play()]);
    const input = await deps([scene], { [key]: 'video/mp4' });
    expect(input.assets.media('video', scene)).toMatchObject({
      id: 'stage:' + key,
      present: true,
      format: 'mp4',
      durationMs: 2000,
    });
    expect(input.assets.media('other', scene)).toBeNull();
  });
  it('does not declare a soundtrack for a silent clip', async () => {
    const scene = slide({ id: 'video', type: 'video', src: 'clip' }, [play()]);
    vi.stubGlobal('document', {
      createElement: () => ({
        duration: 2,
        set src(_url: string) {
          queueMicrotask(() => this.onloadedmetadata());
        },
        onloadedmetadata() {},
        captureStream: () => ({ getTracks: () => [], getAudioTracks: () => [] }),
        removeAttribute() {},
      }),
    });
    try {
      const input = await deps([scene], { clip: 'video/mp4' }, { videoProbe: undefined });
      const ir = compileVideoTimeline({ stage, scenes: [scene] }, input);
      const project = emitHyperframes(ir, { width: 1280, height: 720 });
      expect(project.files.find((f) => f.path === 'index.html')?.content).toContain(
        'data-has-audio="false"',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('keeps narration and video with the same timeline asset id in separate plan entries', async () => {
    const scene = slide({ type: 'video', id: 'video', mediaRef: 'clip' }, [
      say('stage:clip'),
      play(),
    ]);
    const input = await deps([scene], { 'stage:clip': 'audio/mpeg', clip: 'video/mp4' });
    const ir = compileVideoTimeline({ stage, scenes: [scene] }, input);
    const entries = ir.assets.entries.filter((e) => e.assetId === 'stage:clip');
    expect(entries.map((e) => [e.kind, e.present, e.dedupOf])).toEqual([
      ['audio', true, undefined],
      ['video', true, undefined],
    ]);
  });
  it('isolates repeated element ids by scene and probes a shared reference only once', async () => {
    const actions = [play(), play(), play()];
    const scenes = ['a', 'long', 'a'].map((mediaRef, i) =>
      slide({ id: 'video', type: 'video', mediaRef }, [actions[i]], String(i)),
    );
    const videoProbe = vi.fn(async (blob: Blob) => blob.size * 1000);
    const input = await deps(scenes, { a: 'video/mp4', long: 'video/mp4' }, { videoProbe });
    expect(videoProbe).toHaveBeenCalledTimes(2);
    expect(actions.map((action) => input.timing.videoDurationMs(action))).toEqual([
      1000, 4000, 1000,
    ]);
    expect(scenes.map((scene) => input.assets.media('video', scene)?.id)).toEqual([
      'stage:a',
      'stage:long',
      'stage:a',
    ]);
  });
  it('keeps a playable clip with unknown duration distinct from a rejected clip', async () => {
    const scene = slide({ type: 'video', id: 'video', src: 'clip' }, [play()]);
    for (const result of [null, 'unplayable'] as const) {
      const input = await deps([scene], { clip: 'video/mp4' }, { videoProbe: async () => result });
      expect(input.assets.media('video', scene)?.present).toBe(result === null);
      expect(input.timing.videoDurationMs(play())).toBeNull();
    }
  });
  it('measures only targeted slides and returns the content geometry', async () => {
    const box = { x: 11, y: 19, w: 18, h: 25, centerX: 20, centerY: 31.5 };
    const measureSlideElementGeometry = vi.fn(async () => new Map([['text', box]]));
    const target = slide({ id: 'text', type: 'text' }, [
      { type: 'spotlight', elementId: 'text' },
      { type: 'laser', elementId: 'text' },
      play(),
    ]);
    const plain = slide({ type: 'text' }, [], 'plain');
    const input = await deps([target, plain], {}, { measureSlideElementGeometry });
    expect(measureSlideElementGeometry).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
      'text',
      'video',
    ]);
    expect(input.geometry.contentGeometry('text', target)).toEqual(box);
    expect(input.geometry.contentGeometry('text', plain)).toBeNull();
  });
});
