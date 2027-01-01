/**
 * What a file is called and labelled has to agree wherever a course becomes an
 * archive: in the course package, for the import that reads it, and in the plan
 * of a video export. The labels follow the stored type; the bytes are not
 * inspected, except those of narration.
 */
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock(
  '@/lib/server/course-export/assets',
  async () => (await import('../helpers/course-file')).assets,
);
vi.mock('@/lib/server/course-export/public-files', async (original) =>
  (await import('../helpers/course-file')).publicFilesModule(await original()),
);

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import { importedAudioContentType, importedMediaKind } from '@/lib/import/classroom-archive';
import { coursePackage } from '@/lib/server/course-export/course-package';
import type { Scene } from '@/lib/types/stage';
import {
  buildTimeline,
  buildTimelineOptions,
  normalizeScenes,
  planAssets,
  type AssetMeta,
} from '@/lib/video-export';
import { canonicalArchiveMedia, type ArchiveMediaKind } from '@/lib/video-export/archive-media';
import type { AssetPlanEntry } from '@/lib/video-export/ir';

import { courseFile, online, stored } from '../helpers/course-file';
import { playVideo, slide, speech, stubAssets, stubProbe } from '../video-export/helpers';

interface MetadataCase {
  name: string;
  value(kind: ArchiveMediaKind): { mimeType: string; extension: string };
}

const metadataCases: MetadataCase[] = [
  {
    name: 'valid',
    value: (kind) =>
      ({
        image: { mimeType: 'image/png', extension: 'png' },
        video: { mimeType: 'video/webm', extension: 'webm' },
        audio: { mimeType: 'audio/wav', extension: 'wav' },
      })[kind],
  },
  { name: 'empty', value: () => ({ mimeType: '', extension: '' }) },
  {
    name: 'application/octet-stream',
    value: () => ({ mimeType: 'application/octet-stream', extension: 'application/octet-stream' }),
  },
  {
    name: 'contradictory allowlisted',
    value: (kind) =>
      kind === 'image'
        ? { mimeType: 'video/mp4', extension: 'mp4' }
        : { mimeType: 'image/jpeg', extension: 'jpg' },
  },
  {
    name: 'non-allowlisted',
    value: (kind) =>
      ({
        image: { mimeType: 'image/tiff', extension: 'tiff' },
        video: { mimeType: 'video/x-matroska', extension: 'mkv' },
        audio: { mimeType: 'audio/aiff', extension: 'aiff' },
      })[kind],
  },
  { name: 'uppercase compound', value: () => ({ mimeType: 'TAR.GZ', extension: 'TAR.GZ' }) },
];

const expectedByKind = {
  image: { fallbackExtension: 'jpg', fallbackMime: 'image/jpeg', validExtension: 'png' },
  video: { fallbackExtension: 'mp4', fallbackMime: 'video/mp4', validExtension: 'webm' },
  audio: { fallbackExtension: 'mp3', fallbackMime: 'audio/mpeg', validExtension: 'wav' },
} as const;

function plannedEntry(kind: 'audio' | 'video', meta: AssetMeta): AssetPlanEntry {
  const scene =
    kind === 'audio'
      ? slide('scene', [speech('speech', 'Narration')])
      : slide('scene', [playVideo('play', 'clip')]);
  const source = normalizeScenes([scene]).scenes;
  const timeline = buildTimeline(source, buildTimelineOptions(stubProbe({}, { play: 1_000 })));
  const assets = kind === 'audio' ? stubAssets({ speech: meta }) : stubAssets({}, { clip: meta });
  const result = planAssets(source, timeline.scenes, assets);
  const planned = result.plan.entries.find((item) => item.kind === kind);
  if (!planned) throw new Error(`Missing ${kind} plan entry`);
  return planned;
}

const LEGACY_URL = 'https://example.test/narration';

/** The package of a course with an image, a video and two narrated lines, all of these types. */
async function packaged({ value }: MetadataCase) {
  const file = (kind: ArchiveMediaKind) => ({
    mime: value(kind).mimeType,
    bytes: new TextEncoder().encode(kind),
  });
  stored.set('ast_image', file('image'));
  stored.set('ast_video', file('video'));
  stored.set('ast_audio', file('audio'));
  online.set(LEGACY_URL, file('audio'));
  const box = { left: 0, top: 0, width: 10, height: 10, rotate: 0 };
  const scene = {
    ...slide('scene', [
      speech('stored', 'Narration', { audioId: 'ast_audio' }),
      speech('legacy', 'Narration', { audioUrl: LEGACY_URL }),
    ]),
    content: {
      type: 'slide',
      canvas: {
        id: 'canvas',
        elements: [
          { ...box, id: 'image', type: 'image', src: 'ast_image' },
          { ...box, id: 'video', type: 'video', src: 'ast_video', mediaRef: 'ast_video' },
        ],
      },
    },
  } as unknown as Scene;
  const { bytes } = await courseFile(coursePackage, { scenes: [scene] });
  const zip = await JSZip.loadAsync(bytes);
  const { mediaIndex } = JSON.parse(
    await zip.file('manifest.json')!.async('string'),
  ) as ClassroomManifest;
  return Object.entries(mediaIndex).map(([path, entry]) => {
    expect(zip.file(path)).not.toBeNull();
    return { path, ...entry };
  });
}

afterEach(() => {
  stored.clear();
  online.clear();
});

describe('archive media labels', () => {
  // A stored image or video with the type of the other is what its type says.
  it.each(metadataCases.filter(({ name }) => name !== 'contradictory allowlisted'))(
    'agree in a course package for $name metadata',
    async (metadata) => {
      const valid = metadata.name === 'valid';
      const index = await packaged(metadata);
      const of = (ref: string) => index.find(({ sourceRef }) => sourceRef === ref)!;
      for (const kind of ['image', 'video'] as const) {
        const { path, mimeType } = of(`ast_${kind}`);
        const { validExtension, fallbackExtension, fallbackMime } = expectedByKind[kind];
        expect(path.split('.').at(-1)).toBe(valid ? validExtension : fallbackExtension);
        expect(mimeType).toBe(valid ? metadata.value(kind).mimeType : fallbackMime);
        expect(importedMediaKind(mimeType!)).toBe(kind);
      }
      for (const ref of ['ast_audio', LEGACY_URL]) {
        const entry = of(ref);
        const { validExtension, fallbackExtension } = expectedByKind.audio;
        expect(entry.format).toBe(valid ? validExtension : fallbackExtension);
        expect(entry.path.endsWith(`.${entry.format}`)).toBe(true);
        expect(importedAudioContentType(entry)).toBe(entry.mimeType);
        expect(canonicalArchiveMedia('audio', { extension: entry.format })).toEqual({
          extension: entry.format,
          mimeType: entry.mimeType,
        });
      }
    },
  );

  it.each(metadataCases)('agree in a video plan for $name metadata', ({ name, value }) => {
    for (const kind of ['audio', 'video'] as const) {
      const { mimeType, extension: format } = value(kind);
      const expected = expectedByKind[kind];
      const extension = name === 'valid' ? expected.validExtension : expected.fallbackExtension;
      const planned = plannedEntry(kind, {
        id: `${kind}-${name}`,
        present: true,
        mimeType,
        format,
      });
      expect(planned).toMatchObject({
        assetId: `${kind}-${name}`,
        kind,
        path:
          kind === 'audio' ? `audio/001-scene/speech-001.${extension}` : `media/clip.${extension}`,
        present: true,
      });
      expect(canonicalArchiveMedia(kind, { extension: format, mimeType })).toEqual({
        extension,
        mimeType: name === 'valid' ? mimeType : expected.fallbackMime,
      });
    }
  });
});
