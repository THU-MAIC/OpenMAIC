import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { importedDocument } from '@/lib/import/classroom-archive';
import { describe, expect, it, vi } from 'vitest';
import * as linked from '@/lib/server/course-export/public-files';
import * as proxy from '@/lib/server/proxy-fetch';
import { DOMParser } from 'linkedom';
import JSZip from 'jszip';
import type { ExportContext } from '@/lib/server/course-export/runner';
import { interactivePages } from '@/lib/server/course-export/interactive';
import { courseSnapshot } from '@/lib/server/course-export/snapshot';
import { powerPoint, resourcePack } from '@/lib/server/course-export/slides';
import { subtitles } from '@/lib/server/course-export/video';
import { courseFiles } from '@/lib/server/course-export/files';

const mocks = vi.hoisted(() => ({ local: vi.fn(), identify: vi.fn() }));
vi.mock('@/lib/server/classroom-media-files', () => ({ classroomMediaAt: mocks.local }));
vi.mock('@/lib/server/course-export/assets', () => ({
  courseAssets: async () => ({
    identify: mocks.identify,
    read: async () => new Uint8Array([1, 2, 3]),
  }),
}));

function context(
  elements: unknown[],
  actions: unknown[] = [],
  background?: unknown,
  slideId = 'slide',
  size = { viewportSize: 960, viewportRatio: 9 / 16 },
) {
  const canvas = {
    id: slideId,
    background,
    ...size,
    elements,
    theme: { fontName: 'Arial', fontColor: '#000', backgroundColor: '#fff', themeColors: ['#000'] },
  };
  const scene = {
    id: 's',
    title: 'Demo',
    type: 'slide',
    content: { type: 'slide', canvas },
    actions,
  };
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
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="16" fill="red"/></svg>';
  it.each([powerPoint, resourcePack])('uses the saved canvas and CSS font in %s', async (make) => {
    const ctx = context(
      [
        {
          id: 'label',
          type: 'text',
          left: 960,
          top: 640,
          width: 320,
          height: 128,
          rotate: 0,
          content:
            '<p style="font-family: &quot;A &amp; B&quot;, serif; font-size: 32px">Label</p>',
        },
      ],
      [],
      undefined,
      'slide',
      { viewportSize: 1280, viewportRatio: 0.6 },
    );
    const chunks = [];
    for await (const part of make(ctx)) chunks.push(part);
    const zip = await deckOf(chunks, make === resourcePack);
    expect(await zip.file('ppt/presentation.xml')!.async('string')).toContain(
      '<p:sldSz cx="9144000" cy="5486400"/>',
    );
    const xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
    expect(xml).toContain('<a:off x="6858000" y="4572000"/>');
    expect(xml).toContain('<a:ext cx="2286000" cy="914400"/>');
    expect(xml).toContain('typeface="A &amp; B"');
    expect(xml).toContain('sz="1800"');
  });

  it.each([
    ['cover', 'image/svg+xml; charset=utf-8'],
    ['cover.svg', ''],
    ['cover.SVG?v=1', 'application/octet-stream'],
  ])('embeds a fetched SVG background and its preview for %s (%s)', async (path, type) => {
    const src = `https://example.test/${path}`;
    const files = vi.spyOn(linked, 'publicFiles').mockReturnValue({
      fetch: async () =>
        new Response(Buffer.from(svg), {
          headers: type ? { 'Content-Type': type } : {},
        }),
      close: () => {},
    });
    try {
      const ctx = context([], [], { type: 'image', image: { src, size: 'cover' } });
      const chunks = [];
      for await (const part of powerPoint(ctx)) chunks.push(part);
      const zip = await deckOf(chunks, false);
      expect(await zip.file(/\.svg$/)[0]!.async('string')).toBe(svg);
      const png = await zip.file(/\.png$/)[0]!.async('uint8array');
      expect(png.slice(0, 8)).toEqual(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10));
    } finally {
      files.mockRestore();
    }
  });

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

  it.each(['ogg', 'vorbis', 'flac', 'aac', 'webm'])(
    'times %s speech by its bytes even when labelled MP3',
    async (format) => {
      const head = Buffer.alloc(64);
      const tail = Buffer.alloc(27);
      let clip: Buffer;
      if (format === 'ogg' || format === 'vorbis') {
        head.write('OggS');
        if (format === 'ogg') {
          head.write('OpusHead', 28);
          head.writeUInt16LE(312, 38);
        } else {
          head.write('\x01vorbis', 28);
          head.writeUInt32LE(44100, 40);
        }
        tail.write('OggS');
        tail.writeBigInt64LE(BigInt(format === 'ogg' ? 144312 : 132300), 6);
        clip = Buffer.concat([head, Buffer.alloc(1024 * 1024), tail]);
      } else if (format === 'flac') {
        head.write('fLaC');
        head[4] = 128;
        head[7] = 34;
        head.writeBigUInt64BE((BigInt(48000) << BigInt(44)) | BigInt(144000), 18);
        clip = head;
      } else if (format === 'aac') {
        // AAC-LC, 32 kHz, 250 frames of 1024 samples.
        // Make one frame cross the probe's 1 MiB boundary.
        const frame = Buffer.alloc(5011);
        frame.write('fff15480001ffc', 'hex');
        frame.writeUInt16BE((frame.length << 5) & 65535, 4);
        frame[3] |= frame.length >>> 11;
        clip = Buffer.alloc(250 * frame.length, frame);
      } else {
        const ticks = Buffer.alloc(8);
        ticks.writeDoubleBE(3000);
        clip = Buffer.concat([Buffer.from('1a45dfa38018538067901549a9668b448988', 'hex'), ticks]);
      }
      mocks.identify.mockResolvedValue({
        bytes: clip.length,
        mime: 'audio/mpeg',
        async *stream() {
          yield clip.subarray(0, 17);
          yield clip.subarray(17, clip.length - 9);
          yield clip.subarray(-9);
        },
      });
      const ctx = context(
        [],
        [
          { id: 'a', type: 'speech', text: 'First', audioId: 'voice' },
          { id: 'b', type: 'speech', text: 'Next' },
        ],
      );
      const result = await subtitles({ ...ctx, options: { format: 'subtitles-srt' } }).next();
      expect(result.value?.toString()).toContain(
        format === 'aac' ? '00:00:08,000 -->' : '00:00:03,000 -->',
      );
    },
  );

  // The browser compiler starts the next cue at 5.000s and 18.146s at 1080p.
  it.each([
    [1, '05,000'],
    [6, '18,167'],
  ])('holds a list of %i questions before the next narration', async (count, start) => {
    const quiz = {
      id: 'quiz',
      stageId: 'stage',
      title: 'Quiz',
      order: 0,
      type: 'quiz',
      content: {
        type: 'quiz',
        questions: Array.from({ length: count }, (_, i) => ({
          id: 'q' + i,
          type: 'single',
          question: 'Which phase comes next?',
          options: ['New moon', 'First quarter', 'Full moon', 'Last quarter'],
        })),
      },
      actions: [],
    };

    const ctx = context([], [{ id: 'say', type: 'speech', text: 'High tide' }]);
    ctx.source.scenes.unshift(quiz as unknown as (typeof ctx.source.scenes)[number]);
    const result = await subtitles({ ...ctx, options: { format: 'subtitles-srt' } }).next();
    expect(String(result.value)).toContain(`00:00:${start} -->`);
  });

  it('times local subtitles from the narration header and a trailing movie box', async () => {
    const mib = 1024 * 1024;
    const wav = Buffer.alloc(mib);
    wav.write('RIFF');
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt32LE(mib, 28);
    wav.write('data', 36);
    wav.writeUInt32LE(2 * mib, 40);
    const box = (name: string, ...parts: Buffer[]) => {
      const bytes = Buffer.concat([Buffer.alloc(8), ...parts]);
      bytes.writeUInt32BE(bytes.length);
      bytes.write(name, 4);
      return bytes;
    };
    const mvhd = Buffer.alloc(16);
    mvhd.writeUInt32BE(1000, 12);
    const tkhd = Buffer.alloc(84);
    tkhd.writeUInt32BE(3500, 20);
    tkhd.writeUInt16BE(100, 76);
    tkhd.writeUInt16BE(80, 80);
    const movie = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)));
    const media = box('mdat', Buffer.alloc(mib));
    mocks.identify.mockImplementation(async (ref: string) =>
      ref === 'voice'
        ? {
            bytes: 44 + 2 * mib,
            mime: 'audio/wav',
            async *stream() {
              yield wav;
              throw new Error('Read past the narration header');
            },
          }
        : {
            bytes: media.length + movie.length,
            mime: 'video/mp4',
            async *stream() {
              yield media.subarray(0, 4);
              yield media.subarray(4);
              yield movie.subarray(0, 6);
              yield movie.subarray(6);
            },
          },
    );
    const ctx = context(
      [{ ...video, poster: undefined }],
      [
        { id: 'a', type: 'speech', text: 'First', audioId: 'voice' },
        { id: 'b', type: 'play_video', elementId: 'v' },
        { id: 'c', type: 'speech', text: 'Second' },
      ],
    );
    const result = await subtitles({ ...ctx, options: { format: 'subtitles-srt' } }).next();
    expect(result.value?.toString()).toContain('00:00:05,500 -->');
  });

  it('streams the original clip to the poster endpoint before embedding it', async () => {
    vi.stubEnv('RENDER_SERVICE_URL', 'http://localhost:9000');
    const sent: string[] = [];
    const request = vi.spyOn(proxy, 'proxyFetch').mockImplementation(async (_, init) => {
      sent.push(await new Response(init?.body).text());
      return new Response('poster', {
        headers: { 'content-type': 'image/png', 'x-openmaic-render-owner-bound': '1' },
      });
    });
    try {
      mocks.identify.mockResolvedValue({
        bytes: 4,
        mime: 'video/mp4',
        async *stream() {
          yield Buffer.from('cl');
          yield Buffer.from('ip');
        },
      });
      const chunks = [];
      for await (const part of powerPoint(context([{ ...video, poster: undefined }])))
        chunks.push(part);
      expect(sent).toEqual(['clip']);
      const zip = await deckOf(chunks, false);
      const media = await Promise.all(
        zip.file(/^ppt\/media\//).map((entry) => entry.async('string')),
      );
      expect(media).toEqual(expect.arrayContaining(['clip', 'poster']));
    } finally {
      request.mockRestore();
      vi.unstubAllEnvs();
    }
  });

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

  it.each([powerPoint, resourcePack])(
    'keeps picture and link relationships distinct in %s',
    async (make) => {
      const vector = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
      const png =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKAQMAAAC3/F3+AAAAA1BMVEVGgrQW1EH0AAAAC0lEQVQI12NgwAcAAB4AAW6FRzIAAAAASUVORK5CYII=';
      const image = { type: 'image', top: 100, width: 80, height: 80, rotate: 0 };
      const next = { type: 'slide', target: 'next' };
      const web = { type: 'web', target: 'https://example.org/lesson' };
      const ctx = context([
        { ...image, id: 'svg-slide', left: 40, src: vector, link: next },
        { ...image, id: 'png-web', left: 160, src: png, link: web },
        {
          ...image,
          id: 'text',
          type: 'text',
          left: 280,
          content: '<p>Next</p>',
          link: next,
          defaultFontName: 'Arial',
          defaultColor: '#000000',
        },
        { ...image, id: 'svg-web', left: 400, src: vector, link: web },
        { ...image, id: 'png-slide', left: 520, src: png, link: next },
        { ...video, top: 100, left: 640, src: 'data:video/mp4;base64,AQID', poster: png },
      ]);
      const second = context([], [], undefined, 'next').source.scenes[0]!;
      const chunks = [];
      for await (const chunk of make({
        ...ctx,
        source: { ...ctx.source, scenes: [...ctx.source.scenes, { ...second, id: 'second' }] },
      }))
        chunks.push(chunk);
      const zip = await deckOf(chunks, make === resourcePack);
      const parse = async (path: string) =>
        new DOMParser().parseFromString(await zip.file(path)!.async('string'), 'text/xml');
      const slide = await parse('ppt/slides/slide1.xml');
      async function relationships(number: number) {
        const rels = await parse(`ppt/slides/_rels/slide${number}.xml.rels`);
        const entries = Array.from(rels.getElementsByTagName('Relationship'));
        const ids = entries.map((rel) => rel.getAttribute('Id'));
        expect(new Set(ids).size).toBe(ids.length);
        return entries;
      }
      const entries = await relationships(1);
      await relationships(2);

      const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
      function references(tag: string, attr: string) {
        return Array.from(slide.getElementsByTagName(tag))
          .filter((node) => node.getAttribute('action') !== 'ppaction://media')
          .map((node) => {
            const id = node.getAttribute(attr);
            const rel = entries.find((entry) => entry.getAttribute('Id') === id);
            return [
              rel?.getAttribute('Type'),
              rel?.getAttribute('Target'),
              rel?.getAttribute('TargetMode'),
            ];
          });
      }
      const picture = (name: string) => [office + 'image', '../media/image-1-' + name, null];
      expect(references('a:blip', 'r:embed')).toEqual([
        picture('1.png'),
        picture('3.png'),
        picture('4.png'),
        picture('6.png'),
        picture('9.png'),
      ]);
      expect(references('asvg:svgBlip', 'r:embed')).toEqual([picture('2.svg'), picture('5.svg')]);
      const jump = [office + 'slide', 'slide2.xml', null];
      const url = [office + 'hyperlink', web.target, 'External'];
      expect(references('a:hlinkClick', 'r:id')).toEqual([jump, url, jump, url, jump]);
      const clip = '../media/media-1-7.mp4';
      expect(references('a:videoFile', 'r:link')).toEqual([[office + 'video', clip, null]]);
      expect(references('p14:media', 'r:embed')).toEqual([
        ['http://schemas.microsoft.com/office/2007/relationships/media', clip, null],
      ]);
    },
  );

  it('preserves inline pictures and renders an SVG preview from its source', async () => {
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

  it('transfers the design without either copy of learner work on export or legacy import', async () => {
    const source = legacyPBLSceneFixture;
    if (source.type !== 'pbl') throw new Error('expected a project');
    const resolved = resolvePBLContent(source.content);
    if (resolved.kind !== 'legacy') throw new Error('expected legacy course');
    const projectV2 = upgradeLegacyPBLConfigToProjectV2(resolved.projectConfig);
    Object.assign(projectV2, {
      submissions: [{ content: 'private answer' }],
      evaluations: [{ score: 95 }],
      pendingTaskCompletion: { reason: 'ready' },
      runtimeResetEpoch: 3,
    });
    const ctx = context([]);
    const page = { ...source, content: { ...source.content, projectV2 } };
    const pages = interactivePages(ctx.ownerId, ctx.signal);
    try {
      const { manifest } = await courseSnapshot(
        { ...ctx, source: { ...ctx.source, scenes: [page] } },
        { find: async () => null, close() {} },
        pages,
        { playback: true },
      );
      // An old archive may still carry both the legacy mirror and live progress.
      const older = { ...manifest, scenes: [{ ...manifest.scenes[0], content: page.content }] };
      const imported = importedDocument(older, {
        courseId: 'copy',
        newId: () => 'fresh',
        now: 9,
        audio: { pathToId: new Map(), sourceRefToId: new Map() },
        media: { refToNewId: new Map(), posterRefToNewId: new Map(), posterByMediaRef: new Map() },
      });
      expect(imported.scenes[0].id).toBe('fresh');
      for (const scene of [manifest.scenes[0], imported.scenes[0]]) {
        expect(scene.content).not.toHaveProperty('projectConfig');
        expect(scene.content).toMatchObject({
          projectV2: {
            title: projectV2.title,
            uiPhase: 'hero',
            submissions: [],
            evaluations: [],
            threads: [{ messages: [] }],
            milestones: [
              { status: 'active', microtasks: [{ status: 'todo' }] },
              { status: 'locked' },
            ],
          },
        });
        const wire = JSON.parse(JSON.stringify(scene.content));
        expect(wire).not.toHaveProperty('projectV2.pendingTaskCompletion');
        expect(wire).not.toHaveProperty('projectV2.runtimeResetEpoch');
      }
      expect(projectV2.submissions).toHaveLength(1);
    } finally {
      pages.close();
    }
  });

  it('keeps the original file reader for legacy narration', async () => {
    const audioUrl = '/api/classroom-media/c/audio/clip.mp3';
    const ctx = context([], [{ type: 'speech', text: 'Word', audioUrl }]);
    const file = {
      bytes: 3,
      mime: 'audio/mpeg',
      read: vi.fn(async () => new Uint8Array([1, 2, 3])),
    };
    const pages = interactivePages(ctx.ownerId, ctx.signal);
    try {
      const snapshot = await courseSnapshot(ctx, { find: async () => file, close() {} }, pages, {
        playback: true,
      });
      expect([...snapshot.files.values()][0]?.read).toBe(file.read);
    } finally {
      pages.close();
    }
  });

  it.each([
    'course-package',
    'html',
    'pptx',
    'resource-pack',
    'video',
    'video-project',
    'subtitles-srt',
    'subtitles-vtt',
  ] as const)('budgets local audio by how %s reads it', async (format) => {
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
      if (format !== 'course-package' && format !== 'html') expect(last?.stream).toBeDefined();
      else expect(last).toBeNull();
    } finally {
      course.close();
    }
  });
});
