/**
 * Where the media of a course goes in its package, and the narration an old
 * course names by URL only. Without a browser or a server in it: the Runtime's
 * course package and the browser's offline HTML both use it.
 */
import { isSlideContent, slideMediaSlotDescriptors } from '@openmaic/dsl';

import { sniffAudioBlob } from '@/lib/media/sniff-audio-container';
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

export function mediaPosterArchiveMetadata() {
  return canonicalArchiveMedia('image', {});
}

export function mediaPosterArchivePath(index: number): string {
  const { extension } = mediaPosterArchiveMetadata();
  return `media/asset-${index + 1}.poster.${extension}`;
}

/** Bytes fetched from a legacy audio URL during export, with its assigned archive path. */
export interface LegacyAudioBlob {
  zipPath: string;
  blob: Blob;
  format: string;
  mimeType: string;
  /** The legacy URL the narration was fetched from — its natural source ref. */
  sourceRef: string;
}

/** Exact media-index metadata serialized for one fetched legacy narration asset. */
export function legacyAudioMediaIndexEntry(file: LegacyAudioBlob): MediaIndexEntry {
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
  load: (url: string) => Promise<Blob | null>,
): Promise<{
  audioUrlToPath: Map<string, string>;
  blobs: LegacyAudioBlob[];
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
  const blobs: LegacyAudioBlob[] = [];
  const audioUrlToPath = new Map<string, string>();
  const rescuedAudioOwnerCounts = new Map<string, number>();
  const fetched = await mapWithConcurrency([...uniqueLegacyUrls], 4, async (url) => {
    try {
      const blob = await load(url);
      // Zero-byte responses are not narration: skip the entry (the same
      // outcome the converter gives an unusable URL) rather than archiving
      // an empty file.
      return { url, blob: blob && blob.size > 0 ? blob : null };
    } catch {
      return { url, blob: null };
    }
  });
  for (const result of fetched) {
    if (!result) continue;
    const { url, blob } = result;
    if (!blob) continue;
    const sniffed = await sniffAudioBlob(blob);
    const canonical = sniffed
      ? canonicalArchiveMedia('audio', { extension: sniffed })
      : canonicalArchiveMedia('audio', { mimeType: blob.type });
    const format = canonical.extension;
    const zipPath = legacyAudioArchivePath(blobs.length, format);
    audioUrlToPath.set(url, zipPath);
    for (const [audioId, ownerCount] of rescuedOwnerCountsByUrl.get(url) ?? []) {
      rescuedAudioOwnerCounts.set(
        audioId,
        (rescuedAudioOwnerCounts.get(audioId) ?? 0) + ownerCount,
      );
    }
    blobs.push({ zipPath, blob, format, mimeType: canonical.mimeType, sourceRef: url });
  }
  const fullyRescuedAudioIds = new Set(
    [...rescuedAudioOwnerCounts].flatMap(([audioId, rescuedCount]) =>
      rescuedCount === audioOwnerCounts.get(audioId) ? [audioId] : [],
    ),
  );
  return { audioUrlToPath, blobs, fullyRescuedAudioIds };
}
