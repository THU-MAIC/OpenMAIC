import { describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import type { ExportContext } from '@/lib/server/course-export/runner';
import { courseSnapshot } from '@/lib/server/course-export/snapshot';
import { powerPoint, resourcePack } from '@/lib/server/course-export/slides';
import { courseFiles } from '@/lib/server/course-export/files';

const mocks = vi.hoisted(() => ({ local: vi.fn(), identify: vi.fn() }));
vi.mock('@/lib/server/classroom-media-files', () => ({ classroomMediaAt: mocks.local }));
vi.mock('@/lib/server/course-export/assets', () => ({
  courseAssets: async () => ({
    identify: mocks.identify,
    read: async () => new Uint8Array([1, 2, 3]),
  }),
}));

function context(elements: unknown[], actions: unknown[] = [], background?: unknown) {
  const canvas = {
    id: 'slide',
    background,
    viewportSize: 960,
    viewportRatio: 9 / 16,
    elements,
    theme: { fontName: 'Arial', fontColor: '#000', backgroundColor: '#fff', themeColors: ['#000'] },
  };
  const scene = { id: 's', type: 'slide', content: { type: 'slide', canvas }, actions };
  return {
    source: { stage: { id: 'c' }, scenes: [scene] },
    options: { format: 'pptx' },
    ownerId: 'owner',
    name: 'Deck.zip',
    signal: new AbortController().signal,
    progress: async () => {},
  } as unknown as ExportContext;
}

async function deckOf(chunks: Uint8Array[], inPack: boolean) {
  const options = { checkCRC32: true };
  const archive = await JSZip.loadAsync(Buffer.concat(chunks), options);
  return inPack
    ? await JSZip.loadAsync(await archive.file('Deck.pptx')!.async('uint8array'), options)
    : archive;
}

describe('media in course exports', () => {
  const video = {
    id: 'v',
    type: 'video',
    src: 'clip',
    poster: 'cover',
    left: 0,
    top: 0,
    width: 120,
    height: 90,
    rotate: 0,
  };

  it.each([powerPoint, resourcePack])('streams repeated clips and audio in %s', async (make) => {
    mocks.identify.mockImplementation(async (ref: string) => {
      if (ref === 'gone') return null;
      if (ref === 'cover') return { bytes: 3, mime: 'image/png' };
      return {
        bytes: 4,
        mime: ref === 'clip' ? 'video/mp4' : 'audio/mpeg',
        async *stream() {
          yield Buffer.from(ref.slice(0, 2));
          yield Buffer.from(ref.slice(2));
        },
      };
    });
    const file = make(
      context([
        video,
        { ...video, id: 'v2' },
        { ...video, id: 'a', type: 'audio', src: 'song' },
        { ...video, id: 'v3', src: 'gone' },
      ]),
    );
    const chunks = [];
    for (;;) {
      const part = await file.next();
      if (part.done) {
        expect(part.value.notices.missingMedia).toBe(1);
        break;
      }
      chunks.push(part.value);
    }
    const zip = await deckOf(chunks, make === resourcePack);
    const payloads = await Promise.all(
      zip.file(/^ppt\/media\//).map((entry) => entry.async('string')),
    );
    expect(payloads.filter((value) => value === 'clip')).toHaveLength(2);
    expect(payloads).toContain('song');
    expect(payloads).toContain('\x01\x02\x03');
  });

  it.each([powerPoint, resourcePack])(
    'closes a clip reader on cancellation in %s',
    async (make) => {
      const controller = new AbortController();
      const closed = vi.fn();
      mocks.identify.mockResolvedValue({
        bytes: 4,
        mime: 'video/mp4',
        async *stream(signal: AbortSignal) {
          try {
            yield Buffer.from('cl');
            controller.abort();
            signal.throwIfAborted();
            yield Buffer.from('ip');
          } finally {
            closed();
          }
        },
      });
      const file = make({
        ...context([{ ...video, poster: undefined }]),
        signal: controller.signal,
      });
      const drain = async () => {
        while (!(await file.next()).done) continue;
      };
      await expect(drain()).rejects.toMatchObject({ name: 'AbortError' });
      expect(closed).toHaveBeenCalledOnce();
    },
  );

  it.each([powerPoint, resourcePack])('streams pictures across slides in %s', async (make) => {
    const bytes = { photo: 'a photo', wall: 'background', pattern: 'texture' };
    mocks.identify.mockImplementation(async (ref: keyof typeof bytes) => ({
      bytes: 30 * 1024 * 1024,
      mime: ref === 'photo' ? 'image/jpeg' : 'image/png',
      async *stream() {
        yield Buffer.from(bytes[ref].slice(0, 2));
        yield Buffer.from(bytes[ref].slice(2));
      },
    }));
    const image = {
      id: 'photo',
      type: 'image',
      src: 'photo',
      left: 0,
      top: 0,
      width: 240,
      height: 160,
      rotate: 0,
    };
    const clip = {
      shape: 'ellipse',
      range: [
        [10, 10],
        [90, 90],
      ],
    };
    const shape = {
      ...image,
      id: 'shape',
      type: 'shape',
      pattern: 'pattern',
      viewBox: [100, 100],
      path: 'M0 0 L100 0 L100 100 Z',
      fill: '#fff',
    };
    const ctx = context([{ ...image, clip }, shape], [], { type: 'image', image: { src: 'wall' } });
    const second = context([image]);
    const chunks = [];
    for await (const chunk of make({
      ...ctx,
      source: {
        ...ctx.source,
        scenes: [...ctx.source.scenes, { ...second.source.scenes[0]!, id: 'second' }],
      },
    }))
      chunks.push(chunk);
    const zip = await deckOf(chunks, make === resourcePack);
    const photos = zip.file(/^ppt\/media\/.*\.jpeg$/);
    expect(await Promise.all(photos.map((entry) => entry.async('string')))).toEqual([
      'a photo',
      'a photo',
    ]);
    const pictures = zip.file(/^ppt\/media\/.*\.png$/);
    expect(await Promise.all(pictures.map((entry) => entry.async('string')))).toEqual(
      expect.arrayContaining(['background', 'texture']),
    );
    const slide = await zip.file('ppt/slides/slide1.xml')!.async('string');
    expect(slide).toContain('<a:srcRect');
    expect(slide).toContain('prst="ellipse"');
    expect(slide).toContain('<p:bg>');
  });

  it('preserves inline pictures and renders an SVG preview from its source', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="16" fill="red"/></svg>';
    const image = { type: 'image', left: 0, top: 0, width: 40, height: 40, rotate: 0 };
    const file = powerPoint(
      context([
        { ...image, id: 'inline', src: 'data:image/gif;base64,R0lGODlh' },
        {
          ...image,
          id: 'vector',
          src: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'),
        },
      ]),
    );
    const chunks = [];
    for await (const chunk of file) chunks.push(chunk);
    const zip = await deckOf(chunks, false);
    expect(await zip.file(/\.gif$/)[0]!.async('string')).toBe('GIF89a');
    expect(await zip.file(/\.svg$/)[0]!.async('string')).toBe(svg);
    const preview = await zip.file(/^ppt\/media\/.*\.png$/)[0]!.async('nodebuffer');
    expect(preview.readUInt32BE(16)).toBe(600);
  });

  it('limits SVG sources before asking the writer to render previews', async () => {
    mocks.identify.mockResolvedValue({ bytes: 25 * 1024 * 1024, mime: 'image/svg+xml' });
    const file = powerPoint(context([{ id: 'vector', type: 'image', src: 'large' }]));
    await expect(file.next()).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  });

  it('streams a large poster with its video', async () => {
    mocks.identify.mockImplementation(async (ref: string) =>
      ref === 'clip'
        ? { bytes: 400 * 1024 * 1024, mime: 'video/mp4' }
        : ref === 'cover'
          ? { bytes: 49 * 1024 * 1024, mime: 'image/png' }
          : null,
    );
    const file = powerPoint(context([video]));
    const chunks = [];
    for await (const chunk of file) chunks.push(chunk);
    const zip = await JSZip.loadAsync(Buffer.concat(chunks));
    expect(zip.file(/^ppt\/media\/.*\.mp4$/)).toHaveLength(1);
    expect(await zip.file(/^ppt\/media\/.*\.png$/)[0]!.async('string')).toBe('\x01\x02\x03');
  });

  it('keeps the original file reader for legacy narration', async () => {
    const audioUrl = '/api/classroom-media/c/audio/clip.mp3';
    const ctx = context([], [{ type: 'speech', text: 'Word', audioUrl }]);
    const file = {
      bytes: 3,
      mime: 'audio/mpeg',
      read: vi.fn(async () => new Uint8Array([1, 2, 3])),
    };
    const snapshot = await courseSnapshot(
      ctx,
      { find: async () => file, close() {} },
      { inline: async (html) => html, unavailableHosts: new Set(), close() {} },
      { playback: true, audioElements: true },
    );
    expect([...snapshot.files.values()][0]?.read).toBe(file.read);
  });

  it.each(['course-package', 'html', 'pptx', 'resource-pack'] as const)(
    'budgets local audio by how %s reads it',
    async (format) => {
      mocks.local.mockResolvedValue({
        size: 21 * 1024 * 1024,
        path: 'package.json',
        contentType: 'audio/mpeg',
      });
      const ctx = context([]);
      const course = await courseFiles({ ...ctx, options: { ...ctx.options, format } });
      try {
        for (let i = 0; i < 9; i++)
          expect(await course.find('/api/classroom-media/c/audio/' + i + '.mp3')).not.toBeNull();
        const last = await course.find('/api/classroom-media/c/audio/last.mp3');
        if (format === 'pptx' || format === 'resource-pack') expect(last?.stream).toBeDefined();
        else expect(last).toBeNull();
      } finally {
        course.close();
      }
    },
  );
});
