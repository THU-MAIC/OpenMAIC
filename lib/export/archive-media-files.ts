/**
 * Where the media of a course goes in its package, and the narration an old
 * course names by URL only. Keep file readers so packaging need not retain
 * every clip in memory.
 */
import { isSlideContent, slideMediaSlotDescriptors } from '@openmaic/dsl';

import type { CourseFile } from '@/lib/server/course-export/files';
import { sniffAudioContainer } from '@/lib/media/sniff-audio-container';
import type { SpeechAction } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { canonicalArchiveMedia } from '@/lib/video-export/archive-media';

import type { MediaIndexEntry } from './classroom-zip-types';

const AUDIO_ARCHIVE_EXTENSIONS = new Set([
  'aac',
  'flac',
  'm4a',
  'mp3',
  'mp4',
  'mpeg',
  'ogg',
  'opus',
  'wav',
  'webm',
]);
const MEDIA_ARCHIVE_EXTENSIONS = new Set([
  'avif',
  'gif',
  'jpeg',
  'jpg',
  'm4v',
  'mov',
  'mp4',
  'ogv',
  'png',
  'svg',
  'webm',
  'webp',
]);

/**
 * Accept only one allowlisted filename suffix. Slashes, backslashes, dot
 * segments, parameters, and unknown values all fall back instead of entering
 * an archive path.
 *
 * Contract boundary: archive paths, extensions, and serialized MIME metadata
 * are a mutually coherent, canonical function of authoritative kind metadata.
 * This code does not inspect or transcode bytes and therefore does not promise
 * that those labels describe the payload. A byte/kind mismatch is already-
 * corrupt store state outside the export contract; runtime and renderer
 * consumers likewise trust the kind metadata.
 */
function canonicalArchiveExtension(
  extension: string | undefined,
  allowed: ReadonlySet<string>,
  fallback: string,
): string {
  if (typeof extension !== 'string' || !/^[a-z0-9]+$/i.test(extension)) return fallback;
  const canonical = extension.toLowerCase();
  return allowed.has(canonical) ? canonical : fallback;
}

export function audioArchivePath(index: number, extension: string | undefined): string {
  return `audio/audio-${index + 1}.${canonicalArchiveExtension(
    extension,
    AUDIO_ARCHIVE_EXTENSIONS,
    'mp3',
  )}`;
}

export function legacyAudioArchivePath(index: number, extension: string | undefined): string {
  return `audio/legacy-${index + 1}.${canonicalArchiveExtension(
    extension,
    AUDIO_ARCHIVE_EXTENSIONS,
    'mp3',
  )}`;
}

export function mediaArchivePath(index: number, extension: string | undefined): string {
  return `media/asset-${index + 1}.${canonicalArchiveExtension(
    extension,
    MEDIA_ARCHIVE_EXTENSIONS,
    'jpg',
  )}`;
}

/** Bytes fetched from a legacy audio URL during export, with its assigned archive path. */
export interface LegacyAudioFile {
  zipPath: string;
  file: CourseFile;
  format: string;
  mimeType: string;
  /** The legacy URL the narration was fetched from — its natural source ref. */
  sourceRef: string;
}

/** Exact media-index metadata serialized for one fetched legacy narration asset. */
export function legacyAudioMediaIndexEntry(file: LegacyAudioFile): MediaIndexEntry {
  return {
    type: 'audio',
    sourceRef: file.sourceRef,
    format: file.format,
    mimeType: file.mimeType,
  };
}

/**
 * Fetch the legacy audio URLs no local row backs, so an unconverted
 * document's narration still reaches the archive: the field itself never
 * enters the manifest, so its bytes must. `load` fetches one. Unique URLs
 * first, then a bounded concurrent fetch so a stalled endpoint costs one
 * timeout rather than one per clip. URLs that will not fetch are skipped --
 * the same outcome the converter gives a dead URL.
 */
export async function collectLegacyAudioForExport(
  scenes: readonly Pick<Scene, 'content' | 'actions' | 'whiteboards'>[],
  audioIdToPath: ReadonlyMap<string, string>,
  load: (url: string) => Promise<CourseFile | null>,
): Promise<{
  audioUrlToPath: Map<string, string>;
  files: LegacyAudioFile[];
  /** Missing stable ids for which every audio owner was rescued by a legacy URL. */
  fullyRescuedAudioIds: Set<string>;
}> {
  const uniqueLegacyUrls = new Set<string>();
  const audioOwnerCounts = new Map<string, number>();
  const rescuedOwnerCountsByUrl = new Map<string, Map<string, number>>();
  const countAudioOwner = (audioId: string) =>
    audioOwnerCounts.set(audioId, (audioOwnerCounts.get(audioId) ?? 0) + 1);
  for (const scene of scenes) {
    const slides = [
      ...(isSlideContent(scene.content) ? [scene.content.canvas] : []),
      ...(scene.whiteboards ?? []),
    ];
    for (const slide of slides) {
      for (const slot of slideMediaSlotDescriptors(slide)) {
        if (slot.kind === 'audio-src' && slot.ref) countAudioOwner(slot.ref);
      }
    }
    for (const action of scene.actions ?? []) {
      if (action.type !== 'speech') continue;
      const stampedId = (action as SpeechAction).audioId;
      if (stampedId) countAudioOwner(stampedId);
      const legacyUrl = (action as { audioUrl?: string }).audioUrl;
      if (!legacyUrl) continue;
      if (stampedId && audioIdToPath.has(stampedId)) continue;
      uniqueLegacyUrls.add(legacyUrl);
      if (stampedId) {
        const ownerCounts = rescuedOwnerCountsByUrl.get(legacyUrl) ?? new Map<string, number>();
        ownerCounts.set(stampedId, (ownerCounts.get(stampedId) ?? 0) + 1);
        rescuedOwnerCountsByUrl.set(legacyUrl, ownerCounts);
      }
    }
  }
  const files: LegacyAudioFile[] = [];
  const audioUrlToPath = new Map<string, string>();
  const rescuedAudioOwnerCounts = new Map<string, number>();
  const fetched = await mapWithConcurrency([...uniqueLegacyUrls], 4, async (url) => {
    try {
      const file = await load(url);
      if (!file?.bytes) return null;
      const sniffed = sniffAudioContainer(await file.read());
      const label = sniffed ? { extension: sniffed } : { mimeType: file.mime };
      return { url, file, canonical: canonicalArchiveMedia('audio', label) };
    } catch {
      return null;
    }
  });
  for (const result of fetched) {
    if (!result) continue;
    const { url, file, canonical } = result;
    const format = canonical.extension;
    const zipPath = legacyAudioArchivePath(files.length, format);
    audioUrlToPath.set(url, zipPath);
    for (const [audioId, ownerCount] of rescuedOwnerCountsByUrl.get(url) ?? []) {
      rescuedAudioOwnerCounts.set(
        audioId,
        (rescuedAudioOwnerCounts.get(audioId) ?? 0) + ownerCount,
      );
    }
    files.push({ zipPath, file, format, mimeType: canonical.mimeType, sourceRef: url });
  }
  const fullyRescuedAudioIds = new Set(
    [...rescuedAudioOwnerCounts].flatMap(([audioId, rescuedCount]) =>
      rescuedCount === audioOwnerCounts.get(audioId) ? [audioId] : [],
    ),
  );
  return { audioUrlToPath, files, fullyRescuedAudioIds };
}
