import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A course whose videos are not all there still has to export: the clip is
 * skipped, its page keeps the still frame and the narration, and the caller
 * learns how many were left out. These tests run the real deps → compile → emit
 * → collect chain and only stub what needs a browser (snapshot, `<video>`
 * probing), Dexie, the asset pool and the network.
 */
const h = vi.hoisted(() => ({
  mediaRows: new Map<string, unknown>(),
  pool: new Map<string, string>(),
  snapshots: [] as Array<{ elements: Array<Record<string, unknown>> }>,
  stage: { stage: { id: 'stage-1', name: 'Course' }, scenes: [] as unknown[] },
  project: null as null | { files: Array<{ path: string; content: string }> },
  zipped: null as null | Map<string, Blob>,
}));

vi.mock('@/lib/device-storage/database', () => ({
  mediaFileKey: (stageId: string, ref: string) => `${stageId}:${ref}`,
  db: {
    audioFiles: {
      get: async (id: string) => ({ id, blob: new Blob(['speech']), format: 'mp3', createdAt: 0 }),
    },
    mediaFiles: { get: async (id: string) => h.mediaRows.get(id) },
  },
}));
vi.mock('@/lib/media/resolve-audio-bytes', () => ({
  resolveAudioBlob: async () => new Blob(['speech'], { type: 'audio/mpeg' }),
}));
vi.mock('@/lib/media/use-asset-url', () => ({
  withAssetUrl: async (ref: string, fn: (url: string | null) => unknown) =>
    fn(h.pool.get(ref) ?? null),
}));
vi.mock('@openmaic/renderer/snapshot', () => ({
  measureSlideElementGeometry: async () => new Map(),
  slideToPng: async (slide: { elements: Array<Record<string, unknown>> }) => {
    h.snapshots.push(structuredClone(slide));
    return new Blob(['png'], { type: 'image/png' });
  },
}));
vi.mock('@/lib/store', () => ({ useStageStore: { getState: () => h.stage } }));
vi.mock('@/lib/video-export-app/resolve-stage-name', () => ({
  resolveExportStageName: async () => 'Course',
}));
vi.mock('@/lib/video-export-app/quiz-layout', () => ({
  createQuizLayoutProbe: async () => ({ measureQuestionList: () => null }),
}));
vi.mock('@/lib/video-export-app/package-zip', () => ({
  packageVideoZip: async (project: typeof h.project, blobs: Map<string, Blob>) => {
    h.project = project;
    h.zipped = blobs;
    return new Blob(['zip']);
  },
}));

import { buildExportZip, compileSubtitles } from '@/lib/video-export-app/build-export-zip';
import {
  clearPendingMediaAllocations,
  recordPendingMediaAllocation,
} from '@/lib/media/pending-media-allocations';
import { useMediaGenerationStore, type MediaTask } from '@/lib/store/media-generation';

const STAGE_ID = 'stage-1';
const SPEECH_MS = 2_000;
const VIDEO_MS = 4_000;
/** What the fake network answers, by URL; anything else is a 404. */
const network = new Map<string, () => Response | Promise<Response>>();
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

function task(over: Partial<MediaTask>): MediaTask {
  return {
    elementId: 'gen_vid_1',
    type: 'video',
    status: 'generating',
    prompt: '',
    params: {},
    retryCount: 0,
    stageId: STAGE_ID,
    ...over,
  };
}

function videoRow(ref: string, over: Record<string, unknown> = {}) {
  h.mediaRows.set(`${STAGE_ID}:${ref}`, {
    id: `${STAGE_ID}:${ref}`,
    stageId: STAGE_ID,
    type: 'video',
    blob: new Blob([]),
    mimeType: 'video/mp4',
    size: 0,
    prompt: '',
    params: '',
    createdAt: 0,
    ...over,
  });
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
  h.stage.scenes = scenes;
  const result = await buildExportZip({ resolution: '720p', locale: 'en-US' });
  const file = (name: string) => h.project!.files.find((f) => f.path.endsWith(name))!.content;
  const manifest = JSON.parse(file('openmaic-video-manifest.json'));
  return { result, html: file('index.html'), manifest: manifest.timeline ?? manifest };
}

const videoSources = (html: string) =>
  [...html.matchAll(/<video [^>]*src="assets\/([^"]+)"/g)].map((match) => match[1]);

/** Everything the page references is in the archive, which is what a render needs. */
function expectNoDanglingMedia(html: string) {
  const referenced = [...html.matchAll(/src="assets\/([^"]+)"/g)].map((match) => match[1]);
  const planned = referenced.filter((path) => !path.startsWith('vendor/'));
  expect(planned.filter((path) => !h.zipped!.has(path))).toEqual([]);
}

beforeEach(() => {
  h.mediaRows.clear();
  h.pool.clear();
  h.snapshots.length = 0;
  network.clear();
  clearPendingMediaAllocations();
  useMediaGenerationStore.setState({ tasks: {} });
  vi.stubGlobal('document', { createElement: fakeMediaElement });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => network.get(url)?.() ?? new Response(null, { status: 404 })),
  );
  let seq = 0;
  // Blob contents are not readable synchronously; the size marks the rejected bytes.
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    (blob) => `blob:mock/${++seq}${(blob as Blob).size === 'garbage'.length ? '#garbage' : ''}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('video export with a video that is not there', () => {
  const REMOTE = 'https://cdn.example/v.mp4';
  const cases: Array<[name: string, video: Record<string, unknown>, setup: () => void]> = [
    [
      'is still generating',
      { mediaRef: 'gen_vid_1' },
      () => useMediaGenerationStore.setState({ tasks: { gen_vid_1: task({}) } }),
    ],
    [
      'is regenerating over an older file',
      { mediaRef: 'gen_vid_1' },
      () => {
        videoRow('gen_vid_1', { blob: mp4('old') });
        useMediaGenerationStore.setState({ tasks: { gen_vid_1: task({ status: 'pending' }) } });
      },
    ],
    [
      'failed to generate',
      { mediaRef: 'gen_vid_1' },
      () => {
        videoRow('gen_vid_1', { error: 'refused' });
        useMediaGenerationStore.setState({ tasks: { gen_vid_1: task({ status: 'failed' }) } });
      },
    ],
    ['has no media record', { mediaRef: 'gen_vid_1' }, () => {}],
    ['has no reference at all', { src: '' }, () => {}],
    ['is gone from the asset pool', { src: 'ast_gone', mediaRef: 'ast_gone' }, () => {}],
    ['answers 404', { src: REMOTE }, () => {}],
    [
      'answers 404 behind a stored URL',
      { mediaRef: 'gen_vid_1' },
      () => {
        videoRow('gen_vid_1', { ossKey: REMOTE });
      },
    ],
    [
      'fails on the network',
      { src: REMOTE },
      () => network.set(REMOTE, () => Promise.reject(new TypeError('offline'))),
    ],
    [
      'answers with an empty file',
      { src: REMOTE },
      () => network.set(REMOTE, () => new Response(new Blob([]))),
    ],
    [
      'answers with something that is not a video',
      { src: REMOTE },
      () => network.set(REMOTE, () => new Response('garbage')),
    ],
  ];

  it.each(cases)('skips it when it %s', async (_name, video, setup) => {
    setup();
    const { result, html, manifest } = await exportCourse(videoPage(1, video));

    expect(result).toMatchObject({ skippedVideoCount: 1, missingCount: 0, errorCount: 0 });
    expect(videoSources(html)).toEqual([]);
    expectNoDanglingMedia(html);
    // The page runs for its narration, with no hole where the video was.
    expect(manifest.scenes[0].narration.map((n: { startMs: number }) => n.startMs)).toEqual([
      0,
      SPEECH_MS,
    ]);
    expect(manifest.totalDurationMs).toBe(2 * SPEECH_MS);
    expect(h.zipped!.has('frames/001-page-1.png')).toBe(true);
    // The still shows the canvas's empty-video box, not a video over a dead URL.
    expect(h.snapshots[0].elements[0].src).toBe('');
  });

  it('keeps the videos that are there and the timing after a skipped one', async () => {
    videoRow('gen_vid_2', { blob: mp4() });
    const { result, html, manifest } = await exportCourse(
      videoPage(1, { mediaRef: 'gen_vid_1' }),
      videoPage(2, { mediaRef: 'gen_vid_2' }),
    );

    expect(result.skippedVideoCount).toBe(1);
    expect(videoSources(html)).toEqual(['media/video-2.mp4']);
    expectNoDanglingMedia(html);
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
    const { result, html, manifest } = await exportCourse(
      videoPage(1, { mediaRef: 'gen_vid_1' }, false),
      videoPage(2, { mediaRef: 'gen_vid_2' }, false),
    );

    expect(result.skippedVideoCount).toBe(2);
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
    const { result } = await exportCourse(page);

    expect(result.skippedVideoCount).toBe(1);
    // The stale action stays in the report as before: no media and no element.
    expect(result.errorCount).toBe(2);
  });

  it('uses the stored cover for the still page', async () => {
    videoRow('gen_vid_1', { ossKey: REMOTE, poster: new Blob(['cover'], { type: 'image/jpeg' }) });
    await exportCourse(videoPage(1, { mediaRef: 'gen_vid_1' }));
    expect(h.snapshots[0].elements[0]).toMatchObject({
      src: '',
      poster: expect.stringMatching(/^blob:mock\//),
    });
  });

  it('cues the subtitles-only download like the exported video', async () => {
    h.stage.scenes = [videoPage(1, { mediaRef: 'gen_vid_1' })];
    const { srt } = await compileSubtitles({ resolution: '720p', locale: 'en-US' });
    expect(srt).toContain('00:00:02,000 --> 00:00:04,000');
  });
});

describe('video export with a finished video the document does not name yet', () => {
  const POOL_URL = 'blob:pool/finished';
  beforeEach(() => {
    h.pool.set('ast_finished', POOL_URL);
    network.set(POOL_URL, () => new Response(mp4()));
  });

  it('exports the video its task names', async () => {
    useMediaGenerationStore.setState({
      tasks: { gen_vid_1: task({ status: 'done', objectUrl: 'ast_finished' }) },
    });
    const { result, html } = await exportCourse(videoPage(1, { mediaRef: 'gen_vid_1' }));
    expect(result.skippedVideoCount).toBe(0);
    expect(videoSources(html)).toEqual(['media/video.mp4']);
    expectNoDanglingMedia(html);
    // The still page outside the clip resolves it too.
    expect(h.snapshots[0].elements[0].src).toMatch(/^blob:mock\//);
  });

  it('exports stored bytes whose write-back to the document failed', async () => {
    useMediaGenerationStore.setState({ tasks: { gen_vid_1: task({ status: 'failed' }) } });
    recordPendingMediaAllocation({
      stageId: STAGE_ID,
      placeholderRef: 'gen_vid_1',
      assetId: 'ast_finished',
    });
    const { result, html } = await exportCourse(videoPage(1, { mediaRef: 'gen_vid_1' }));
    expect(result.skippedVideoCount).toBe(0);
    expect(videoSources(html)).toEqual(['media/video.mp4']);
  });

  it('includes a skipped video in the next export once it is there', async () => {
    const page = videoPage(1, { mediaRef: 'gen_vid_1' });
    useMediaGenerationStore.setState({ tasks: { gen_vid_1: task({}) } });
    expect((await exportCourse(page)).result.skippedVideoCount).toBe(1);

    useMediaGenerationStore.setState({
      tasks: { gen_vid_1: task({ status: 'done', objectUrl: 'ast_finished' }) },
    });
    const { result, html } = await exportCourse(page);
    expect(result.skippedVideoCount).toBe(0);
    expect(videoSources(html)).toEqual(['media/video.mp4']);
  });
});
