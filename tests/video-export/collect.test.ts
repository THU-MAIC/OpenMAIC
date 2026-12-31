import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { slideToPng } from '@openmaic/renderer/snapshot';
import { collectVideoAssets } from '@/lib/video-export-app/asset-collector';
import { openBytes } from '../import/_package';
import { VIDEO_PACKAGE_MAX_BYTES, videoPackage } from '@/lib/server/course-export/video';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';
import type { ExportContext } from '@/lib/server/course-export/runner';
import {
  sourceDeps,
  type VideoSource,
  type VideoTimelineRecords,
} from '@/lib/video-export-app/source';
import type { VideoTimeline } from '@/lib/video-export';
import type { Scene } from '@/lib/types/stage';

vi.mock('@openmaic/renderer/snapshot', () => ({
  slideToPng: vi.fn(async () => new Blob(['png'])),
}));
const frame = { assetId: 'frame:s1', kind: 'frame', path: 'frames/s1.png', present: true } as const;
let records: VideoTimelineRecords;
const urls: Blob[] = [];
beforeEach(() => {
  records = { audio: new Map(), media: new Map(), videos: new Map(), html: new Map() };
  urls.length = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => 'blob:' + urls.push(blob as Blob));
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function collect(entries: VideoTimeline['assets']['entries'], scenes: Scene[] = []) {
  return collectVideoAssets({ assets: { entries } } as VideoTimeline, scenes, records, {
    frameWidth: 1280,
  });
}
function add(ref: string, kind: 'image' | 'video') {
  const mime = kind === 'image' ? 'image/png' : 'video/mp4';
  records.media.set(ref, { id: 'stage:' + ref, kind, mime, blob: new Blob([ref], { type: mime }) });
}
async function snapshot(elements: unknown[], background?: string) {
  const canvas = {
    elements,
    background: background ? { type: 'image', image: { src: background } } : undefined,
  };
  const scene = { id: 's1', content: { type: 'slide', canvas } } as unknown as Scene;
  const { blobs, missing } = await collect([frame], [scene]);
  expect(missing).toEqual([]);
  expect(await blobs.get(frame.path)?.text()).toBe('png');
  expect(slideToPng).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ width: 1280 }),
  );
  return vi.mocked(slideToPng).mock.calls[0][0] as unknown as {
    elements: Array<{ src: string; poster?: string }>;
    background?: { image: { src: string } };
  };
}

function stubFirstFrameDecode(dataUrl: string | null) {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag === 'video') {
        const v: Record<string, unknown> = {
          preload: '',
          muted: false,
          playsInline: false,
          videoWidth: 640,
          videoHeight: 360,
          readyState: 2,
          currentTime: 0,
          duration: 4,
          onloadeddata: null,
          onseeked: null,
          onerror: null,
          removeAttribute: () => {},
        };
        Object.defineProperty(v, 'src', {
          set() {
            queueMicrotask(() => {
              (v.onloadeddata as (() => void) | null)?.();
              // Setting currentTime (the nudge) triggers a seek in a real video.
              queueMicrotask(() => (v.onseeked as (() => void) | null)?.());
            });
          },
        });
        return v as unknown as HTMLElement;
      }
      // canvas
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => {} }),
        toDataURL: () => {
          if (dataUrl === null) throw new Error('tainted');
          return dataUrl;
        },
      } as unknown as HTMLElement;
    },
  });
}

describe('collectVideoAssets', () => {
  it('copies exact audio, video and HTML bytes once per owner', async () => {
    const html = '<!doctype html>\n<h1>Frozen widget</h1>';
    const audio = new Blob(['speech']);
    const video = new Blob(['movie']);
    records.audio.set('stage:clip', audio);
    records.videos.set('stage:clip', video);
    records.html.set('interactive:s1', html);
    const { blobs, missing } = await collect([
      { assetId: 'stage:clip', kind: 'audio', path: 'a', present: true },
      { assetId: 'stage:clip', kind: 'audio', path: 'a', present: true, dedupOf: 'stage:clip' },
      { assetId: 'stage:clip', kind: 'video', path: 'v', present: true },
      { assetId: 'interactive:s1', kind: 'html', path: 'h', present: true },
    ]);
    expect([...blobs.keys()]).toEqual(['a', 'v', 'h']);
    expect(blobs.get('a')).toBe(audio);
    expect(blobs.get('v')).toBe(video);
    expect(await blobs.get('h')?.text()).toBe(html);
    expect(blobs.get('h')?.type).toBe('text/html;charset=utf-8');
    expect(missing).toEqual([]);
  });
  it('reports missing owners and ignores absent and duplicate entries', async () => {
    const { missing } = await collect([
      frame,
      ...(['audio', 'video', 'html', 'image', 'poster'] as const).map((kind) => ({
        assetId: 'gone',
        kind,
        path: kind,
        present: true,
      })),
      { ...frame, path: 'absent', present: false },
      { ...frame, dedupOf: 'frame:s1' },
    ]);
    expect(missing).toEqual([frame.path, 'audio', 'video', 'html', 'image', 'poster']);
  });
  it('resolves background and image keys on a clone and releases both URLs', async () => {
    add('bg', 'image');
    add('photo', 'image');
    const image = { type: 'image', src: 'photo' };
    const slide = await snapshot([image], 'bg');
    expect(slide.background?.image.src).toBe('blob:1');
    expect(slide.elements[0].src).toBe('blob:2');
    expect(image.src).toBe('photo');
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.flat()).toEqual(['blob:1', 'blob:2']);
  });
  it('packages shape patterns and chart pictures and inlines them for offline capture', async () => {
    const pattern = '/api/classroom-media/stage/media/fill.png';
    const picture = 'https://example.org/point.png';
    const inline = 'data:image/png;base64,Yw==';
    const elements = [
      { type: 'shape', pattern },
      {
        type: 'chart',
        importedStyle: {
          series: [{ pointImages: { 0: picture, 1: inline } }, { pointImages: { 2: pattern } }],
        },
      },
    ];
    const scene = { id: 's1', type: 'slide', content: { type: 'slide', canvas: { elements } } };
    const context = {
      source: { stage: { id: 'stage' }, scenes: [scene] },
      options: { format: 'video-project' },
      signal: new AbortController().signal,
    } as unknown as ExportContext;
    const chunks = [];
    for await (const chunk of videoPackage(context, async () => ({
      find: async (ref) => ({
        bytes: 1,
        mime: 'image/png',
        read: async () => new Uint8Array([ref === pattern ? 97 : 98]),
      }),
      close() {},
    })))
      chunks.push(chunk);
    const zip = await openBytes(Buffer.concat(chunks));
    const source: VideoSource = JSON.parse(Buffer.from(await zip.read('source.json')).toString());
    expect(Object.keys(source.media).sort()).toEqual([pattern, picture]);
    const deps = await sourceDeps(
      source,
      async (path, type) => new Blob([new Uint8Array(await zip.read(path))], { type }),
      {},
    );
    records = deps.records;
    await collect([frame], source.scenes);
    expect(vi.mocked(slideToPng).mock.calls[0][0].elements).toEqual([
      { type: 'shape', pattern: 'data:image/png;base64,YQ==' },
      {
        type: 'chart',
        importedStyle: {
          series: [
            { pointImages: { 0: 'data:image/png;base64,Yg==', 1: inline } },
            { pointImages: { 2: 'data:image/png;base64,YQ==' } },
          ],
        },
      },
    ]);
  });
  it('allows media over 320 MiB and rejects archives exceeding the 1 GiB video package limit', async () => {
    expect(VIDEO_PACKAGE_MAX_BYTES).toBe(IMPORT_PACKAGE_MAX_BYTES - 4096);
    const clip = '/api/classroom-media/stage/media/clip.mp4';
    const scene = {
      id: 's1',
      type: 'slide',
      content: { type: 'slide', canvas: { elements: [{ type: 'video', src: clip }] } },
    };
    const context = {
      source: { stage: { id: 'stage' }, scenes: [scene] },
      options: { format: 'video-project' },
      signal: new AbortController().signal,
    } as unknown as ExportContext;
    const oneMiB = Buffer.alloc(1024 * 1024);
    const streamOf = (chunks: number) => ({
      find: async (ref: string) =>
        ref === clip
          ? {
              bytes: chunks * oneMiB.byteLength,
              mime: 'video/mp4',
              read: async () => new Uint8Array(),
              async *stream() {
                for (let i = 0; i < chunks; i++) yield oneMiB;
              },
            }
          : null,
      close() {},
    });

    let totalBytes = 0;
    for await (const chunk of videoPackage(context, async () => streamOf(321))) {
      totalBytes += chunk.byteLength;
    }
    expect(totalBytes).toBeGreaterThan(320 * 1024 * 1024);
    expect(totalBytes).toBeLessThanOrEqual(VIDEO_PACKAGE_MAX_BYTES);

    const drainOversized = async () => {
      for await (const _chunk of videoPackage(context, async () => streamOf(1024))) {
        // consume stream until limit trips
      }
    };
    await expect(drainOversized()).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  });
  it('releases URLs when capture fails', async () => {
    add('photo', 'image');
    vi.mocked(slideToPng).mockRejectedValueOnce(new Error('capture failed'));
    const scene = {
      id: 's1',
      content: { type: 'slide', canvas: { elements: [{ type: 'image', src: 'photo' }] } },
    } as unknown as Scene;
    expect((await collect([frame], [scene])).missing).toEqual([frame.path]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
  });
  it('resolves a concrete video key ahead of a stale ref and uses the independent poster', async () => {
    add('cover', 'image');
    add('stale', 'video');
    add('/clip.mp4', 'video');
    const slide = await snapshot([
      { type: 'video', mediaRef: 'stale', src: '/clip.mp4', poster: 'cover' },
    ]);
    expect(slide.elements[0]).toMatchObject({ src: 'blob:2', poster: 'blob:1' });
    expect(await Promise.all(urls.map((b) => b.text()))).toEqual(['cover', '/clip.mp4']);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });
  it('keeps inline data and drops missing keys without fetching them', async () => {
    const data = 'data:image/png;base64,AAAA';
    const video = 'data:video/mp4;base64,AAAA';
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const slide = await snapshot(
      [
        { type: 'image', src: data },
        { type: 'image', src: 'gone' },
        { type: 'video', src: video, poster: data },
        { type: 'video', src: '/gone', poster: 'gone' },
      ],
      'gone',
    );
    expect(slide.background?.image.src).toBe('');
    expect(slide.elements.map((e) => e.src)).toEqual([data, '', video, '']);
    expect(slide.elements[2].poster).toBe(data);
    expect(slide.elements[3].poster).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['data:image/png;base64,FIRSTFRAME', null])(
    'uses the first frame when available and tolerates decode failure (%s)',
    async (data) => {
      stubFirstFrameDecode(data);
      add('clip', 'video');
      const slide = await snapshot([{ type: 'video', mediaRef: 'clip' }]);
      expect(slide.elements[0].src).toBe('blob:1');
      expect(slide.elements[0].poster).toBe(data ?? undefined);
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    },
  );
});
