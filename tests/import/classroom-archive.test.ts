import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Slide } from '@openmaic/dsl';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import {
  importedDocument,
  mediaRefFromZipPath,
  rewriteAudioRefsToIds,
  rewriteImportedSlideMediaRefs,
  rewriteImportedVideoManifest,
  storeImportedAudio,
  storeImportedMedia,
  type ImportedAsset,
} from '@/lib/import/classroom-archive';

describe('the files and references of an imported classroom', () => {
  /** What was stored, by the id it was given. */
  let stored: Map<string, ImportedAsset & { text: string }>;
  beforeEach(() => {
    stored = new Map();
  });

  /** The text files of a package, by path. */
  type Files = Map<string, string>;
  const storeFrom = (files: Files) => async (asset: ImportedAsset) => {
    const id = `ast_${stored.size + 1}`;
    stored.set(id, { ...asset, text: files.get(asset.path)! });
    return id;
  };
  const storeMedia = (files: Files, manifest: ClassroomManifest) =>
    storeImportedMedia((path) => files.has(path), manifest, storeFrom(files));
  const storeAudio = (files: Files, manifest: ClassroomManifest) =>
    storeImportedAudio((path) => files.has(path), manifest, storeFrom(files));
  const textOf = (id: string) => stored.get(id)?.text;

  it('round-trips adversarial refs through safe media and audio archive paths', async () => {
    const refs = ['../evil', 'a/b', 'a/../collision', 'collision'];
    const mediaPaths = refs.map((_, index) => `media/asset-${index + 1}.png`);
    const audioPaths = refs.map((_, index) => `audio/audio-${index + 1}.mp3`);
    const zip = new Map<string, string>();
    for (const [index, path] of mediaPaths.entries()) zip.set(path, `media-${refs[index]}`);
    for (const [index, path] of audioPaths.entries()) zip.set(path, `audio-${refs[index]}`);

    const slide = {
      id: 'adversarial-slide',
      background: { type: 'image', image: { src: refs[3] } },
      elements: [
        { id: 'image', type: 'image', src: refs[0] },
        { id: 'video', type: 'video', src: refs[1], mediaRef: refs[1], poster: refs[2] },
        ...refs.map((ref, index) => ({ id: `audio-${index}`, type: 'audio', src: ref })),
      ],
    } as unknown as Slide;
    const manifest = {
      formatVersion: 1,
      exportedAt: new Date(0).toISOString(),
      appVersion: 'test',
      stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
      agents: [],
      scenes: [
        {
          type: 'slide',
          title: 'Adversarial refs',
          order: 0,
          content: { type: 'slide', canvas: slide },
          actions: refs.map((_, index) => ({
            id: `speech-${index}`,
            type: 'speech' as const,
            text: `Speech ${index}`,
            audioRef: audioPaths[index],
          })),
        },
      ],
      mediaIndex: Object.fromEntries([
        ...mediaPaths.map((path, index) => [
          path,
          {
            type: 'generated' as const,
            sourceRef: refs[index],
            mimeType: index === 1 ? 'video/mp4' : 'image/png',
          },
        ]),
        ...audioPaths.map((path, index) => [
          path,
          { type: 'audio' as const, sourceRef: refs[index], format: 'mp3' },
        ]),
      ]),
    } satisfies ClassroomManifest;

    const mediaMappings = await storeMedia(zip, manifest);
    const audioMappings = await storeAudio(zip, manifest);
    const rewritten = rewriteImportedSlideMediaRefs(
      slide,
      mediaMappings,
      audioMappings.sourceRefToId,
    );
    const rewrittenActions = rewriteAudioRefsToIds(
      manifest.scenes[0].actions ?? [],
      audioMappings.pathToId,
    );
    const mediaIds = refs.map((ref) => mediaMappings.refToNewId.get(ref));
    const audioIds = refs.map((ref) => audioMappings.sourceRefToId.get(ref));

    expect(new Set(mediaIds).size).toBe(refs.length);
    expect(new Set(audioIds).size).toBe(refs.length);
    expect(rewritten.background).toMatchObject({ image: { src: mediaIds[3] } });
    expect(rewritten.elements[0]).toMatchObject({ src: mediaIds[0] });
    expect(rewritten.elements[1]).toMatchObject({
      src: mediaIds[1],
      mediaRef: mediaIds[1],
      poster: mediaIds[2],
    });
    refs.forEach((_, index) => {
      expect(rewritten.elements[index + 2]).toMatchObject({ src: audioIds[index] });
      expect(rewrittenActions[index]).toMatchObject({ audioId: audioIds[index] });
    });
    await Promise.all(
      refs.map(async (ref, index) => {
        expect(textOf(mediaIds[index]!)).toBe(`media-${ref}`);
        expect(textOf(audioIds[index]!)).toBe(`audio-${ref}`);
      }),
    );
  });

  it('gives the video and its poster ids of their own, also where the package names assets', async () => {
    const sourceVideoId = 'ast_source_video';
    const sourcePosterId = 'ast_source_poster';
    const videoPath = `media/${sourceVideoId}.mp4`;
    const posterPath = `media/${sourcePosterId}.jpg`;
    const zip = new Map<string, string>();
    zip.set(videoPath, 'imported-video');
    zip.set(videoPath.replace(/\.\w+$/, '.poster.jpg'), 'imported-poster');
    zip.set(posterPath, 'imported-poster');

    const slide = {
      id: 'slide-1',
      viewportSize: 1000,
      viewportRatio: 0.5625,
      theme: {
        fontName: 'Arial',
        fontColor: '#111111',
        backgroundColor: '#ffffff',
        themeColors: ['#111111'],
      },
      elements: [
        {
          id: 'video-1',
          type: 'video',
          src: sourceVideoId,
          mediaRef: sourceVideoId,
          poster: sourcePosterId,
          left: 0,
          top: 0,
          width: 100,
          height: 56,
          rotate: 0,
          autoplay: false,
        },
      ],
    } as Slide;
    const manifest = {
      formatVersion: 1,
      exportedAt: new Date(0).toISOString(),
      appVersion: 'test',
      stage: {
        name: 'Imported',
        createdAt: 1,
        updatedAt: 1,
        videoManifest: { [sourceVideoId]: { type: 'video', prompt: 'Clip' } },
      },
      agents: [],
      scenes: [
        {
          type: 'slide',
          title: 'Scene',
          order: 1,
          content: { type: 'slide', canvas: slide },
        },
      ],
      mediaIndex: {
        [videoPath]: { type: 'generated', mimeType: 'video/mp4', size: 14, prompt: 'Clip' },
        [posterPath]: {
          type: 'generated',
          mimeType: 'image/jpeg',
          size: 15,
          prompt: 'Poster',
        },
      },
    } satisfies ClassroomManifest;

    const mappings = await storeMedia(zip, manifest);
    const importedSlide = rewriteImportedSlideMediaRefs(slide, mappings);
    const importedManifest = rewriteImportedVideoManifest(manifest.stage.videoManifest, mappings);
    const newVideoId = mappings.refToNewId.get(sourceVideoId)!;
    const newPosterId = mappings.refToNewId.get(sourcePosterId)!;

    expect(newVideoId).not.toBe(sourceVideoId);
    expect(newPosterId).not.toBe(sourcePosterId);
    // The poster beside the video is the indexed one, stored once.
    expect([...stored.keys()]).toEqual([newVideoId, newPosterId]);
    expect(importedSlide.elements[0]).toMatchObject({
      src: newVideoId,
      mediaRef: newVideoId,
      poster: newPosterId,
    });
    expect(importedManifest).toEqual({
      [newVideoId]: { type: 'video', prompt: 'Clip' },
    });
    expect(textOf(newVideoId)).toBe('imported-video');
    expect(textOf(newPosterId)).toBe('imported-poster');
  });

  it.each(['__proto__', 'constructor'])(
    'round-trips the adversarial media ref %s through every generated-media alias map',
    async (adversarialRef) => {
      const zip = new Map<string, string>();
      const videoRef = adversarialRef;
      const indexedPosterRef = `${adversarialRef}-indexed-poster`;
      const videoPath = `media/${videoRef}.mp4`;
      const indexedPosterPath = `media/${indexedPosterRef}.jpg`;
      zip.set(videoPath, `video-${adversarialRef}`);
      zip.set(videoPath.replace(/\.mp4$/, '.poster.jpg'), `sibling-${adversarialRef}`);
      zip.set(indexedPosterPath, `poster-${adversarialRef}`);

      const slide = {
        id: `slide-${adversarialRef}`,
        elements: [
          {
            id: `video-${adversarialRef}`,
            type: 'video',
            src: videoRef,
            mediaRef: videoRef,
            poster: indexedPosterRef,
          },
        ],
      } as unknown as Slide;
      const manifest = {
        formatVersion: 1,
        exportedAt: new Date(0).toISOString(),
        appVersion: 'test',
        stage: {
          name: 'Imported',
          createdAt: 1,
          updatedAt: 1,
          videoManifest: Object.fromEntries([
            [videoRef, { type: 'video', prompt: adversarialRef }],
          ]),
        },
        agents: [],
        scenes: [
          {
            type: 'slide',
            title: 'Scene',
            order: 0,
            content: { type: 'slide', canvas: slide },
          },
        ],
        mediaIndex: Object.fromEntries([
          [videoPath, { type: 'generated', mimeType: 'video/mp4' }],
          [indexedPosterPath, { type: 'generated', mimeType: 'image/jpeg' }],
        ]),
      } satisfies ClassroomManifest;

      const mappings = await storeMedia(zip, manifest);
      const rewrittenSlide = rewriteImportedSlideMediaRefs(slide, mappings);
      const rewrittenManifest = rewriteImportedVideoManifest(
        manifest.stage.videoManifest,
        mappings,
      );
      const rewrittenVideo = rewrittenSlide.elements[0] as {
        src: unknown;
        mediaRef?: unknown;
        poster?: unknown;
      };

      expect(typeof rewrittenVideo.src).toBe('string');
      const rewrittenSrc = rewrittenVideo.src as string;
      expect(rewrittenSrc).toBe(mappings.refToNewId.get(videoRef));
      expect(rewrittenVideo.mediaRef).toBe(mappings.refToNewId.get(videoRef));
      expect(rewrittenVideo.poster).toBe(mappings.posterRefToNewId.get(indexedPosterRef));
      expect(mappings.posterByMediaRef.get(videoRef)).toBe(rewrittenVideo.poster);
      expect(Object.keys(rewrittenManifest ?? {})).toEqual([rewrittenSrc]);
      expect(textOf(rewrittenSrc)).toBe(`video-${adversarialRef}`);
      expect(textOf(rewrittenVideo.poster as string)).toBe(`poster-${adversarialRef}`);

      const posterZip = new Map<string, string>();
      const safeVideoRef = `safe-video-${adversarialRef}`;
      const safeVideoPath = `media/${safeVideoRef}.mp4`;
      const adversarialPosterPath = `media/${adversarialRef}.jpg`;
      posterZip.set(safeVideoPath, `safe-video-${adversarialRef}`);
      posterZip.set(safeVideoPath.replace(/\.mp4$/, '.poster.jpg'), `sibling-${adversarialRef}`);
      posterZip.set(adversarialPosterPath, `adversarial-poster-${adversarialRef}`);
      const posterSlide = {
        id: `poster-slide-${adversarialRef}`,
        elements: [
          {
            id: `poster-video-${adversarialRef}`,
            type: 'video',
            src: safeVideoRef,
            mediaRef: safeVideoRef,
            poster: adversarialRef,
          },
        ],
      } as unknown as Slide;
      const posterManifest = {
        ...manifest,
        stage: { ...manifest.stage, videoManifest: undefined },
        scenes: [
          {
            type: 'slide',
            title: 'Poster scene',
            order: 0,
            content: { type: 'slide', canvas: posterSlide },
          },
        ],
        mediaIndex: Object.fromEntries([
          [safeVideoPath, { type: 'generated', mimeType: 'video/mp4' }],
          [adversarialPosterPath, { type: 'generated', mimeType: 'image/jpeg' }],
        ]),
      } satisfies ClassroomManifest;
      const posterMappings = await storeMedia(posterZip, posterManifest);
      const rewrittenPosterVideo = rewriteImportedSlideMediaRefs(posterSlide, posterMappings)
        .elements[0] as { poster?: unknown };

      expect(rewrittenPosterVideo.poster).toBe(posterMappings.refToNewId.get(adversarialRef));
      expect(rewrittenPosterVideo.poster).toBe(posterMappings.posterRefToNewId.get(adversarialRef));
      expect(typeof rewrittenPosterVideo.poster).toBe('string');
      expect(textOf(rewrittenPosterVideo.poster as string)).toBe(
        `adversarial-poster-${adversarialRef}`,
      );
    },
  );

  it('rejects non-string alias values before they reach imported media slots', () => {
    const invalidMappings = {
      refToNewId: new Map<string, unknown>([['source-image', { polluted: true }]]),
      posterRefToNewId: new Map<string, unknown>(),
      posterByMediaRef: new Map<string, unknown>(),
    } as unknown as Parameters<typeof rewriteImportedSlideMediaRefs>[1];

    const rewritten = rewriteImportedSlideMediaRefs(
      {
        id: 'invalid-alias',
        elements: [{ id: 'image', type: 'image', src: 'source-image' }],
      } as unknown as Slide,
      invalidMappings,
    );

    expect(rewritten.elements[0]).toMatchObject({ src: '' });
  });

  it('clears opaque unmapped refs while preserving mapped, generated, and concrete refs', () => {
    const rewritten = rewriteImportedSlideMediaRefs(
      {
        id: 'slide-refs',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          fontName: 'Arial',
          fontColor: '#111111',
          backgroundColor: '#ffffff',
          themeColors: ['#111111'],
        },
        elements: [
          { id: 'mapped', type: 'image', src: 'source-image' },
          { id: 'foreign', type: 'image', src: 'foreign-course-id' },
          { id: 'placeholder', type: 'image', src: 'gen_img_waiting' },
          { id: 'data-image', type: 'image', src: 'data:image/png;base64,AAAA' },
          { id: 'remote-image', type: 'image', src: 'https://example.test/image.png' },
          { id: 'relative-image', type: 'image', src: 'media/user-image.png' },
          {
            id: 'video',
            type: 'video',
            src: 'foreign-video',
            mediaRef: 'foreign-video-ref',
            poster: 'foreign-poster',
          },
          {
            id: 'concrete-video',
            type: 'video',
            src: 'https://example.test/video.mp4',
            mediaRef: 'videos/user-video.mp4',
            poster: 'data:image/jpeg;base64,BBBB',
          },
        ],
      } as unknown as Slide,
      {
        refToNewId: new Map([['source-image', 'ast_new_image']]),
        posterRefToNewId: new Map(),
        posterByMediaRef: new Map(),
      },
    );

    expect(rewritten.elements[0]).toMatchObject({ src: 'ast_new_image' });
    expect(rewritten.elements[1]).toMatchObject({ src: '' });
    expect(rewritten.elements[2]).toMatchObject({ src: 'gen_img_waiting' });
    expect(rewritten.elements[3]).toMatchObject({ src: 'data:image/png;base64,AAAA' });
    expect(rewritten.elements[4]).toMatchObject({ src: 'https://example.test/image.png' });
    expect(rewritten.elements[5]).toMatchObject({ src: 'media/user-image.png' });
    expect(rewritten.elements[6]).toMatchObject({ src: '' });
    expect(rewritten.elements[6]).not.toHaveProperty('mediaRef');
    expect(rewritten.elements[6]).not.toHaveProperty('poster');
    expect(rewritten.elements[7]).toMatchObject({
      src: 'https://example.test/video.mp4',
      mediaRef: 'videos/user-video.mp4',
      poster: 'data:image/jpeg;base64,BBBB',
    });

    expect(
      rewriteImportedVideoManifest(
        {
          foreign: { type: 'video', prompt: 'drop' },
          'https://example.test/video.mp4': { type: 'video', prompt: 'remote' },
          'videos/user-video.mp4': { type: 'video', prompt: 'relative' },
          gen_vid_waiting: { type: 'video', prompt: 'generated' },
        },
        {
          refToNewId: new Map(),
          posterRefToNewId: new Map(),
          posterByMediaRef: new Map(),
        },
      ),
    ).toEqual({
      'https://example.test/video.mp4': { type: 'video', prompt: 'remote' },
      'videos/user-video.mp4': { type: 'video', prompt: 'relative' },
      gen_vid_waiting: { type: 'video', prompt: 'generated' },
    });
  });

  it.each(['media/123', 'api/media?id=1', '/path/to/resource', 'path?query=val'])(
    'preserves the extensionless relative media address %s',
    (address) => {
      const rewritten = rewriteImportedSlideMediaRefs(
        {
          id: 'slide-relative-refs',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          background: { type: 'image', image: { src: address } },
          elements: [
            { id: 'image', type: 'image', src: address },
            {
              id: 'video',
              type: 'video',
              src: address,
              mediaRef: address,
              poster: address,
            },
          ],
        } as unknown as Slide,
        { refToNewId: new Map(), posterRefToNewId: new Map(), posterByMediaRef: new Map() },
      );

      expect(rewritten.background).toMatchObject({ type: 'image', image: { src: address } });
      expect(rewritten.elements[0]).toMatchObject({ src: address });
      expect(rewritten.elements[1]).toMatchObject({
        src: address,
        mediaRef: address,
        poster: address,
      });
    },
  );

  it('falls back to the general ref mapping for an independently indexed poster', () => {
    const rewritten = rewriteImportedSlideMediaRefs(
      {
        id: 'slide-poster',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          fontName: 'Arial',
          fontColor: '#111111',
          backgroundColor: '#ffffff',
          themeColors: ['#111111'],
        },
        elements: [
          {
            id: 'video',
            type: 'video',
            src: 'source-video',
            mediaRef: 'source-video',
            poster: 'source-poster',
          },
        ],
      } as unknown as Slide,
      {
        refToNewId: new Map([
          ['source-video', 'ast_new_video'],
          ['source-poster', 'ast_new_poster'],
        ]),
        posterRefToNewId: new Map(),
        posterByMediaRef: new Map(),
      },
    );

    expect(rewritten.elements[0]).toMatchObject({
      src: 'ast_new_video',
      mediaRef: 'ast_new_video',
      poster: 'ast_new_poster',
    });
  });

  it.each([
    [
      'mapped',
      'source-background',
      { 'source-background': 'ast_new_background' },
      'ast_new_background',
    ],
    ['generated', 'gen_img_background', {}, 'gen_img_background'],
    ['concrete', 'https://example.test/background.png', {}, 'https://example.test/background.png'],
    ['unmapped opaque', 'foreign-background', {}, ''],
  ])(
    'rewrites a %s slide background through the import boundary',
    (_case, src, mapping, expected) => {
      const rewritten = rewriteImportedSlideMediaRefs(
        {
          id: 'slide-background',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          background: { type: 'image', image: { src } },
          elements: [],
        } as unknown as Slide,
        {
          refToNewId: new Map(Object.entries(mapping)),
          posterRefToNewId: new Map(),
          posterByMediaRef: new Map(),
        },
      );

      expect(rewritten.background).toMatchObject({ type: 'image', image: { src: expected } });
    },
  );

  it('stores only the audio the package holds', async () => {
    const zip = new Map<string, string>();
    const missingPath = 'audio/missing.mp3';
    const presentPath = 'audio/present.mp3';
    zip.set(presentPath, 'voice-bytes');
    const manifest = {
      formatVersion: 1,
      exportedAt: new Date(0).toISOString(),
      appVersion: 'test',
      stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
      agents: [],
      scenes: [],
      mediaIndex: {
        [missingPath]: { type: 'audio', format: 'mp3' },
        [presentPath]: { type: 'audio', format: 'mp3' },
      },
    } satisfies ClassroomManifest;
    const mappings = await storeAudio(zip, manifest);

    expect(mappings.pathToId.get(missingPath)).toBeUndefined();
    expect(mappings.pathToId.get(presentPath)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect([...stored.keys()]).toEqual([mappings.pathToId.get(presentPath)]);
  });

  it.each([
    ['short ref first', ['audio/foo.mp3', 'audio/audio/foo.mp3.mp3']],
    ['nested ref first', ['audio/audio/foo.mp3.mp3', 'audio/foo.mp3']],
  ])('keeps ZIP paths and source refs in separate audio namespaces: %s', async (_case, paths) => {
    const zip = new Map<string, string>();
    zip.set('audio/foo.mp3', 'short-ref-bytes');
    zip.set('audio/audio/foo.mp3.mp3', 'nested-ref-bytes');
    const mediaIndex = Object.fromEntries(
      paths.map((path) => [
        path,
        {
          type: 'audio' as const,
          format: 'mp3',
          sourceRef: path === 'audio/foo.mp3' ? 'foo' : 'audio/foo.mp3',
        },
      ]),
    );
    const manifest = {
      formatVersion: 1,
      exportedAt: new Date(0).toISOString(),
      appVersion: 'test',
      stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
      agents: [],
      scenes: [],
      mediaIndex,
    } as unknown as ClassroomManifest;

    const mappings = await storeAudio(zip, manifest);

    expect(textOf(mappings.pathToId.get('audio/foo.mp3')!)).toBe('short-ref-bytes');
    expect(textOf(mappings.pathToId.get('audio/audio/foo.mp3.mp3')!)).toBe('nested-ref-bytes');
    expect(mappings.sourceRefToId.get('foo')).toBe(mappings.pathToId.get('audio/foo.mp3'));
    expect(mappings.sourceRefToId.get('audio/foo.mp3')).toBe(
      mappings.pathToId.get('audio/audio/foo.mp3.mp3'),
    );
  });

  it.each([
    ['lexical path first', ['audio/a.mp3', 'audio/z.mp3']],
    ['lexical path last', ['audio/z.mp3', 'audio/a.mp3']],
  ])(
    'resolves duplicate audio source refs by ZIP path deterministically: %s',
    async (_case, paths) => {
      const zip = new Map<string, string>();
      zip.set('audio/a.mp3', 'lexical-winner');
      zip.set('audio/z.mp3', 'later-path');
      const manifest = {
        formatVersion: 1,
        exportedAt: new Date(0).toISOString(),
        appVersion: 'test',
        stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
        agents: [],
        scenes: [],
        mediaIndex: Object.fromEntries(
          paths.map((path) => [path, { type: 'audio', format: 'mp3', sourceRef: 'duplicate' }]),
        ),
      } as unknown as ClassroomManifest;

      const mappings = await storeAudio(zip, manifest);

      expect(mappings.sourceRefToId.get('duplicate')).toBe(mappings.pathToId.get('audio/a.mp3'));
      expect(textOf(mappings.sourceRefToId.get('duplicate')!)).toBe('lexical-winner');
    },
  );

  it('maps prototype-named aliases as strings without crossing path and source namespaces', async () => {
    const zip = new Map<string, string>();
    const cases = [
      ['audio/proto.mp3', '__proto__', 'proto-bytes'],
      ['audio/ctor.mp3', 'constructor', 'constructor-bytes'],
      ['audio/collision.mp3', 'audio/proto.mp3', 'collision-bytes'],
    ] as const;
    for (const [path, , bytes] of cases) zip.set(path, bytes);
    const manifest = {
      formatVersion: 1,
      exportedAt: new Date(0).toISOString(),
      appVersion: 'test',
      stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
      agents: [],
      scenes: [],
      mediaIndex: Object.fromEntries(
        cases.map(([path, sourceRef]) => [path, { type: 'audio', format: 'mp3', sourceRef }]),
      ),
    } as unknown as ClassroomManifest;

    const mappings = await storeAudio(zip, manifest);

    for (const [path, sourceRef, bytes] of cases) {
      const pathId = mappings.pathToId.get(path);
      const sourceId = mappings.sourceRefToId.get(sourceRef);
      expect(typeof pathId).toBe('string');
      expect(typeof sourceId).toBe('string');
      expect(sourceId).toBe(pathId);
      expect(textOf(sourceId!)).toBe(bytes);
    }
    expect(mappings.sourceRefToId.get('audio/proto.mp3')).not.toBe(
      mappings.pathToId.get('audio/proto.mp3'),
    );
  });

  it.each([
    ['forward', ['audio/z.mp3', 'audio/ä.mp3', 'audio/Ω.mp3']],
    ['reverse', ['audio/Ω.mp3', 'audio/ä.mp3', 'audio/z.mp3']],
  ])(
    'uses locale-independent code-unit order for a three-way source alias: %s',
    async (_case, paths) => {
      const zip = new Map<string, string>();
      zip.set('audio/z.mp3', 'code-unit-winner');
      zip.set('audio/ä.mp3', 'latin-diacritic');
      zip.set('audio/Ω.mp3', 'greek');
      const manifest = {
        formatVersion: 1,
        exportedAt: new Date(0).toISOString(),
        appVersion: 'test',
        stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
        agents: [],
        scenes: [],
        mediaIndex: Object.fromEntries(
          paths.map((path) => [path, { type: 'audio', format: 'mp3', sourceRef: 'duplicate' }]),
        ),
      } as unknown as ClassroomManifest;

      const localeCompare = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(() => {
        throw new Error('host locale must not participate in alias ordering');
      });
      const mappings = await storeAudio(zip, manifest).finally(() => localeCompare.mockRestore());
      const winner = mappings.sourceRefToId.get('duplicate');

      expect(winner).toBe(mappings.pathToId.get('audio/z.mp3'));
      expect(textOf(winner!)).toBe('code-unit-winner');
    },
  );

  it('re-derives nested refs with parameterized MIME metadata intact', () => {
    expect(mediaRefFromZipPath('media/nested/course/ref.svg', 'image/svg+xml; charset=utf-8')).toBe(
      'nested/course/ref',
    );
    expect(
      mediaRefFromZipPath(
        'media/nested/course/ref.svg+xml;charset=utf-8',
        'image/svg+xml;charset=utf-8',
      ),
    ).toBe('nested/course/ref');
  });

  it('ignores files marked missing, and index fields of another type than they should have', async () => {
    const files: Files = new Map([
      ['audio/a.mp3', 'a'],
      ['audio/b.mp3', 'b'],
      ['media/c.png', 'c'],
    ]);
    const manifest = {
      scenes: [],
      mediaIndex: {
        'audio/a.mp3': { type: 'audio', mimeType: 7, format: {}, duration: 'long', sourceRef: [] },
        'audio/b.mp3': { type: 'audio', missing: true },
        'media/c.png': null,
      },
    } as unknown as ClassroomManifest;
    const { sourceRefToId } = await storeAudio(files, manifest);
    await storeMedia(files, manifest);
    expect([...stored.values()]).toEqual([
      { path: 'audio/a.mp3', mimeType: 'audio/mp3', kind: 'audio', text: 'a' },
    ]);
    expect(sourceRefToId.get('a')).toBe('ast_1');
  });

  it('builds the course with ids of its own and pages from 1', () => {
    const slide = { id: 's', elements: [], viewportSize: 1000, viewportRatio: 0.5625 };
    const scene = (title: string, order: number) => ({
      type: 'slide',
      title,
      order,
      content: { type: 'slide', canvas: slide },
      actions: [{ id: 'd', type: 'discussion', topic: 'Why?', agentIndex: 1 }],
      multiAgent: { enabled: true, agentIndices: [1, 9] },
    });
    const manifest = {
      stage: { name: '', language: 'zh-CN', createdAt: 5, updatedAt: 6 },
      agents: [
        { name: 'Ada', role: 'teacher' },
        { name: 'Bo', role: 'student' },
      ],
      scenes: [scene('Second', 4), scene('First', 0)],
      mediaIndex: {},
    } as unknown as ClassroomManifest;
    let next = 0;
    const none = {
      refToNewId: new Map(),
      posterRefToNewId: new Map(),
      posterByMediaRef: new Map(),
    };
    const course = importedDocument(manifest, {
      courseId: 'course',
      newId: () => `new-${(next += 1)}`,
      now: 9,
      audio: { pathToId: new Map(), sourceRefToId: new Map() },
      media: none,
    });
    expect(course.stage).toMatchObject({
      id: 'course',
      name: 'Imported Classroom',
      languageDirective: 'zh-CN',
      createdAt: 5,
      updatedAt: 9,
      agentIds: ['new-1', 'new-2'],
      generatedAgentConfigs: [
        { id: 'new-1', name: 'Ada' },
        { id: 'new-2', name: 'Bo' },
      ],
    });
    expect(course.scenes).toMatchObject([
      { id: 'new-3', stageId: 'course', title: 'Second', order: 2 },
      { id: 'new-4', stageId: 'course', title: 'First', order: 1 },
    ]);
    expect(course.scenes[0]).toMatchObject({
      actions: [{ agentId: 'new-2' }],
      multiAgent: { enabled: true, agentIds: ['new-2'] },
    });
  });
});
