import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileStage } from '@/lib/video-export-app/compile-project';
import { sourceDeps, type VideoSource } from '@/lib/video-export-app/source';
import { skippedVideos } from '@/lib/video-export-app/skipped-videos';
import { toSrt, toVtt } from '@/lib/video-export';

const snapshots: Array<{ elements: Array<Record<string, unknown>> }> = [];
const files = new Map<string, Blob>();
vi.mock('@openmaic/renderer/snapshot', () => ({
  measureSlideElementGeometry: async () => new Map(),
  slideToPng: async (slide: { elements: Array<Record<string, unknown>> }) => {
    snapshots.push(structuredClone(slide));
    return new Blob(['png'], { type: 'image/png' });
  },
}));
vi.mock('@/lib/video-export-app/quiz-layout', () => ({
  createQuizLayoutProbe: async () => ({ measureQuestionList: () => null }),
}));
const STAGE_ID = 'stage-1';
const SPEECH_MS = 2_000;
const VIDEO_MS = 4_000;
const mp4 = (body = 'video') => new Blob([body], { type: 'video/mp4' });

/** `<audio>`/`<video>` metadata probe: `garbage` bytes are rejected as media. */
function fakeMediaElement(tag: string) {
  const el: Record<string, unknown> = { removeAttribute: () => undefined };
  Object.defineProperty(el, 'src', {
    set(url: string) {
      queueMicrotask(() => {
        if (url.endsWith('#garbage')) return (el.onerror as () => void)?.();
        el.duration = (tag === 'audio' ? SPEECH_MS : VIDEO_MS) / 1000;
        (el.onloadedmetadata as () => void)?.();
        // The first-frame poster decode has no frame to offer here.
        if (!el.onloadedmetadata) (el.onerror as () => void)?.();
      });
    },
  });
  return el;
}

/** Narration, then the video, then narration again: a stray dwell shifts the last line. */
function videoPage(n: number, video: Record<string, unknown>, narrated = true) {
  const say = (part: string) => ({
    id: `say-${n}-${part}`,
    type: 'speech',
    text: `Line ${part}`,
    audioId: `ast_say_${n}_${part}`,
  });
  const play = { id: `play-${n}`, type: 'play_video', elementId: 'video' };
  return {
    id: `scene-${n}`,
    stageId: STAGE_ID,
    title: `Page ${n}`,
    order: n,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: {
        viewportSize: 1000,
        viewportRatio: 0.5625,
        elements: [
          { id: 'video', type: 'video', left: 0, top: 0, width: 500, height: 280, ...video },
        ],
      },
    },
    actions: narrated ? [say('a'), play, say('b')] : [play],
  };
}

async function exportCourse(...scenes: ReturnType<typeof videoPage>[]) {
  for (const scene of scenes)
    for (const action of scene.actions) {
      if ('audioId' in action)
        files.set(action.audioId, new Blob(['speech'], { type: 'audio/mpeg' }));
    }
  const stage = { id: STAGE_ID, name: 'Course' };
  const source = {
    stage,
    scenes,
    media: Object.fromEntries(
      [...files].map(([path, blob]) => [
        path,
        { path, mime: blob.type, kind: blob.type.split('/')[0] },
      ]),
    ),
    interactive: {},
  } as unknown as VideoSource;
  const deps = sourceDeps(source, async (path) => files.get(path)!, {});
  const { ir, project } = await compileStage(stage, source.scenes, deps, '720p', 'en-US');
  const { files: zip, missing } = await project(null);
  expect(missing).toEqual([]);
  const html = await zip.get('index.html')!.text();
  for (const [, path] of html.matchAll(/src="(assets\/[^"]+)"/g))
    expect(zip.get(path), path).toBeTruthy();
  const manifest = JSON.parse(await zip.get('openmaic-video-manifest.json')!.text());
  return { skipped: skippedVideos(ir), ir, zip, html, manifest: manifest.timeline ?? manifest };
}
const videoSources = (html: string) =>
  [...html.matchAll(/<video [^>]*src="assets\/([^"]+)"/g)].map((match) => match[1]);

beforeEach(() => {
  files.clear();
  snapshots.length = 0;
  vi.stubGlobal('document', { createElement: fakeMediaElement });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('vendor')),
  );
  let seq = 0;
  // Blob contents are not readable synchronously; the size marks the rejected bytes.
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    (blob) => `blob:mock/${++seq}${[0, 7].includes((blob as Blob).size) ? '#garbage' : ''}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('video export with a video that is not there', () => {
  it.each([
    ['has no media record', { mediaRef: 'gen_vid_1' }, undefined],
    ['has no reference at all', { src: '' }, undefined],
    ['has a URL missing from the package', { src: 'https://example.org/gone.mp4' }, undefined],
    ['has an empty file', { src: 'clip' }, mp4('')],
    ['cannot be decoded', { src: 'clip' }, mp4('garbage')],
  ] as const)('skips a video that %s', async (_name, video, blob) => {
    if (blob) files.set('clip', blob);
    const { skipped, html, manifest, zip } = await exportCourse(videoPage(1, video));
    expect(skipped).toBe(1);
    expect(videoSources(html)).toEqual([]);

    // The page runs for its narration, with no hole where the video was.
    expect(manifest.scenes[0].narration.map((n: { startMs: number }) => n.startMs)).toEqual([
      0,
      SPEECH_MS,
    ]);
    expect(manifest.totalDurationMs).toBe(2 * SPEECH_MS);
    expect(zip.get('assets/frames/001-page-1.png')).toBeTruthy();
    // The still shows the canvas's empty-video box, not a video over a dead URL.
    expect(snapshots[0].elements[0].src).toBe('');
  });

  it('keeps the videos that are there and the timing after a skipped one', async () => {
    files.set('gen_vid_2', mp4());
    const { skipped, html, manifest } = await exportCourse(
      videoPage(1, { mediaRef: 'gen_vid_1' }),
      videoPage(2, { mediaRef: 'gen_vid_2' }),
    );

    expect(skipped).toBe(1);
    expect(videoSources(html)).toEqual(['media/video-2.mp4']);

    const [first, second] = manifest.scenes;
    expect(first.durationMs).toBe(2 * SPEECH_MS);
    expect(second.startMs).toBe(2 * SPEECH_MS);
    expect(second.videos[0]).toMatchObject({
      startMs: 3 * SPEECH_MS,
      durationMs: VIDEO_MS,
      durationSource: 'stored',
      present: true,
    });
    expect(second.narration[1].startMs).toBe(3 * SPEECH_MS + VIDEO_MS);
  });

  it('still produces a video when every page is only a missing video', async () => {
    const { skipped, html, manifest } = await exportCourse(
      videoPage(1, { mediaRef: 'gen_vid_1' }, false),
      videoPage(2, { mediaRef: 'gen_vid_2' }, false),
    );

    expect(skipped).toBe(2);
    expect(videoSources(html)).toEqual([]);
    // Each page holds the beat a page without actions gets instead of vanishing.
    const [first, second] = manifest.scenes;
    expect(first.durationMs).toBeGreaterThan(0);
    expect(second.startMs).toBe(first.durationMs);
    expect(second.durationMs).toBe(first.durationMs);
  });

  it('counts a video once however often it is played, and not one deleted from its slide', async () => {
    const page = videoPage(1, { mediaRef: 'gen_vid_1' });
    page.actions.push({ id: 'again', type: 'play_video', elementId: 'video' });
    page.actions.push({ id: 'stale', type: 'play_video', elementId: 'deleted' });
    const { skipped, ir } = await exportCourse(page);

    expect(skipped).toBe(1);
    // The stale action stays in the report as before: no media and no element.
    expect(ir.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'skipped-media', actionId: 'stale' }),
    );
  });

  it('uses the stored cover for the still page', async () => {
    files.set('cover', new Blob(['cover'], { type: 'image/jpeg' }));
    await exportCourse(videoPage(1, { mediaRef: 'gen_vid_1', poster: 'cover' }));
    expect(snapshots[0].elements[0]).toMatchObject({
      src: '',
      poster: expect.stringMatching(/^blob:mock\//),
    });
  });

  it('cues both subtitle formats like the project after a skipped video', async () => {
    const { ir, zip } = await exportCourse(videoPage(1, { mediaRef: 'gone' }));
    expect(toSrt(ir.subtitles)).toContain('00:00:02,000 --> 00:00:04,000');
    expect(toVtt(ir.subtitles)).toContain('00:00:02.000 --> 00:00:04.000');
    expect(await zip.get('subtitles.srt')!.text()).toBe(toSrt(ir.subtitles));
    expect(await zip.get('subtitles.vtt')!.text()).toBe(toVtt(ir.subtitles));
  });
  it('includes a previously missing clip once in the next package even when played twice', async () => {
    const page = videoPage(1, { mediaRef: 'clip' });
    page.actions.push({ id: 'again', type: 'play_video', elementId: 'video' });
    expect((await exportCourse(page)).skipped).toBe(1);
    files.set('clip', mp4());
    const { skipped, zip, ir } = await exportCourse(page);
    expect(skipped).toBe(0);
    expect(ir.scenes[0].videos.map((v) => v.assetRef)).toEqual([
      'media/video.mp4',
      'media/video.mp4',
    ]);
    expect([...zip.keys()].filter((path) => path.endsWith('.mp4'))).toHaveLength(1);
    expect(await zip.get('assets/media/video.mp4')!.text()).toBe('video');
    expect(snapshots.at(-1)?.elements[0].src).toMatch(/^blob:/);
  });
});
