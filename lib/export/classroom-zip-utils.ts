import type { Action, DiscussionAction, SpeechAction } from '@/lib/types/action';
import type { ManifestAction, MediaIndexEntry } from './classroom-zip-types';
import { db, mediaFileKey } from '@/lib/device-storage/database';
import type { AssetManifestEntry } from '@openmaic/dsl';
import type { AudioFileRecord, MediaFileRecord } from '@/lib/device-storage/database';
import { resolveAudioBlob } from '@/lib/media/resolve-audio-bytes';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { resolveStoredBytes } from '@/lib/media/resolve-stored-bytes';
import { canonicalArchiveMedia } from '@/lib/video-export/archive-media';
import { sniffAudioBlob } from '@/lib/media/sniff-audio-container';
import { audioArchivePath, mediaArchivePath, mediaPosterArchivePath } from './archive-media-files';

// ─── Export: Collect Media ─────────────────────────────────────

export interface CollectedAudio {
  zipPath: string;
  sourceRef: string;
  record: AudioFileRecord;
  /** Canonical serialized MIME paired with `record.format` and `zipPath`. */
  mimeType: string;
}

export interface CollectedMedia {
  zipPath: string;
  posterZipPath: string;
  sourceRef: string;
  record: MediaFileRecord;
  elementId: string;
}

/** Exact media-index metadata serialized for one collected narration asset. */
export function collectedAudioMediaIndexEntry(file: CollectedAudio): MediaIndexEntry {
  return {
    type: 'audio',
    sourceRef: file.sourceRef,
    format: file.record.format,
    mimeType: file.mimeType,
    duration: file.record.duration,
    voice: file.record.voice,
  };
}

/** Exact media-index metadata serialized for one collected generated-media asset. */
export function collectedMediaIndexEntry(file: CollectedMedia): MediaIndexEntry {
  return {
    type: 'generated',
    sourceRef: file.sourceRef,
    mimeType: file.record.mimeType,
    size: file.record.size,
    prompt: file.record.prompt,
  };
}

/**
 * Collect the bytes of every audio entry selected by the classroom export.
 * That set includes speech narration and reconstructable slide-audio refs, so
 * no table scan runs here and an orphan audio row cannot ride into the archive.
 * Bytes come only from the shared resolver (pool-first, with the
 * compatibility-row fallback inside it); the row read here supplies the
 * archive's format/duration/voice metadata.
 */
export async function collectAudioFiles(
  entries: readonly AssetManifestEntry[],
): Promise<CollectedAudio[]> {
  const collected = await mapWithConcurrency(entries, 6, async (entry, index) => {
    const audioId = entry.ref;
    // The pool answers first: after a stable-id regeneration whose mirror
    // write failed, the row holds the superseded narration. A ref whose bytes
    // resolve nowhere ships nothing; the caller marks it missing.
    const blob = await resolveAudioBlob(audioId);
    // A row with no usable bytes -- an evicted row (empty blob, no pool
    // resolve) -- must not ship an empty audio file.
    if (!blob || blob.size === 0) return null;
    const record = await db.audioFiles.get(audioId);
    // The container the bytes actually are wins over the stored label, which
    // can be wrong (WAV recorded as mp3); an unrecognized payload keeps it.
    const sniffed = await sniffAudioBlob(blob);
    const canonical = canonicalArchiveMedia('audio', { extension: sniffed ?? record?.format });
    const ext = canonical.extension;
    const resolved = (
      record ? { ...record, blob, format: ext } : { id: audioId, blob, format: ext }
    ) as AudioFileRecord;
    return {
      zipPath: audioArchivePath(index, ext),
      sourceRef: entry.ref,
      record: resolved,
      mimeType: canonical.mimeType,
    } satisfies CollectedAudio;
  });
  return collected.filter((file): file is CollectedAudio => file != null);
}

/**
 * Collect the bytes of every media entry (image/video/poster/background) in
 * the asset manifest. Only referenced assets are archived: the pre-manifest
 * implementation scanned the whole `mediaFiles` table for the stage, which
 * swept rows no document element still references into the ZIP.
 *
 * Bytes come from the shared resolver, pool-first with the supplied
 * compatibility record's blob as its legacy row-fallback level -- so a
 * same-id replacement whose mirror write lagged
 * (MEDIA_COMPATIBILITY_STORE_LAGGED) ships what the classroom renders, and a
 * referenced asset whose bytes exist only in the pool is collected with a
 * synthesized record. A failed row (error set, empty placeholder blob) yields
 * no bytes and ships no empty file. The ZIP predates the response validation
 * the other export paths added, so it keeps its historical lax fetch policy.
 */
export async function collectMediaFiles(
  stageId: string,
  entries: readonly AssetManifestEntry[],
): Promise<CollectedMedia[]> {
  const collected: CollectedMedia[] = [];
  for (const [index, entry] of entries.entries()) {
    const ref = entry.ref;
    const record = await db.mediaFiles.get(mediaFileKey(stageId, ref)).catch(() => undefined);
    const blob = await resolveStoredBytes(ref, {
      record,
      fetchPolicy: { requireOk: false, requireNonEmpty: true },
    });
    // Referenced but with bytes nowhere (pending generation, pruned, failed):
    // the archive simply lacks the file, as it did when no row existed.
    if (!blob) continue;
    const effective: MediaFileRecord = record
      ? { ...record, blob }
      : {
          id: mediaFileKey(stageId, ref),
          stageId,
          type: blob.type.startsWith('video/') ? 'video' : 'image',
          blob,
          mimeType: blob.type,
          size: blob.size,
          prompt: '',
          params: '',
          createdAt: 0,
        };
    // The record kind is authoritative. Canonicalization makes the archive path
    // and serialized MIME agree with it; it intentionally does not sniff or
    // transcode `blob`, whose bytes may expose already-corrupt store state.
    const kind: MediaFileRecord['type'] = effective.type === 'video' ? 'video' : 'image';
    const canonical = canonicalArchiveMedia(kind, { mimeType: effective.mimeType });
    const normalized = { ...effective, type: kind, mimeType: canonical.mimeType };
    collected.push({
      zipPath: mediaArchivePath(index, canonical.extension),
      posterZipPath: mediaPosterArchivePath(index),
      sourceRef: entry.ref,
      record: normalized,
      elementId: ref,
    });
  }
  return collected;
}

/**
 * The poster frames captured for generated videos, without their video bytes,
 * for exports that show a video as its poster only. The poster comes from the
 * same compatibility row {@link collectMediaFiles} reads it from.
 */
export async function collectVideoPosters(
  stageId: string,
  entries: readonly AssetManifestEntry[],
): Promise<Array<{ sourceRef: string; poster: Blob }>> {
  const posters: Array<{ sourceRef: string; poster: Blob }> = [];
  for (const entry of entries) {
    const record = await db.mediaFiles.get(mediaFileKey(stageId, entry.ref)).catch(() => undefined);
    if (record?.poster && record.poster.size > 0 && !record.error) {
      posters.push({ sourceRef: entry.ref, poster: record.poster });
    }
  }
  return posters;
}

// ─── Export: Action Serialization ──────────────────────────────

export function actionsToManifest(
  actions: Action[],
  audioIdToPath: Map<string, string>,
  agentIdToIndex: Map<string, number> = new Map(),
  audioUrlToPath: Map<string, string> = new Map(),
): ManifestAction[] {
  return actions.map((action) => {
    if (action.type === 'speech') {
      const speech = action as SpeechAction;
      // A legacy audioUrl never enters the manifest: the type is gone from
      // the contract, but an unconverted document can still carry one at
      // runtime, and a bare rest-spread would export it. Its bytes travel
      // instead, fetched at export time and mapped to their own zip path.
      const {
        audioId,
        audioUrl: _legacyAudioUrl,
        ...rest
      } = speech as SpeechAction & {
        audioUrl?: string;
      };
      const audioRef =
        (audioId ? audioIdToPath.get(audioId) : undefined) ??
        (_legacyAudioUrl ? audioUrlToPath.get(_legacyAudioUrl) : undefined);
      return {
        ...rest,
        ...(audioRef ? { audioRef } : {}),
      } as ManifestAction;
    }
    if (action.type === 'discussion') {
      const discussion = action as DiscussionAction;
      const { agentId, ...rest } = discussion;
      const agentIndex = agentId ? agentIdToIndex.get(agentId) : undefined;
      return {
        ...rest,
        ...(agentIndex !== undefined ? { agentIndex } : agentId ? { agentId } : {}),
      } as ManifestAction;
    }
    return action as ManifestAction;
  });
}
