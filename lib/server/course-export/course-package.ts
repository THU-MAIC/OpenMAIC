/**
 * The course package (`.maic.zip`): `manifest.json` and the files it names, as
 * `lib/server/course-import` reads them. The media comes first, one file in
 * memory at a time, and the manifest, which says what is there, last.
 */
import { enumerateAssetManifest, isConcreteMediaAddress } from '@openmaic/dsl';
import { createClassroomManifest } from '@openmaic/exporter/zip';

import {
  audioArchivePath,
  collectLegacyAudioForExport,
  legacyAudioMediaIndexEntry,
  mediaArchivePath,
} from '@/lib/export/archive-media-files';
import type { ClassroomManifest, MediaIndexEntry } from '@/lib/export/classroom-zip-types';
import { sniffAudioBlob } from '@/lib/media/sniff-audio-container';
import { ARCHIVE_LIMITS, MANIFEST_PATH } from '@/lib/server/course-import/archive';
import { JobFailure } from '@/lib/server/render-queue/job-errors';
import type { SceneContent } from '@/lib/types/stage';
import { canonicalArchiveMedia } from '@/lib/video-export/archive-media';
import packageJson from '@/package.json';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';

import { courseAssets } from './assets';
import { interactivePages } from './interactive';
import { packageProjects } from './projects';
import { publicFiles } from './public-files';
import type { ExportContext, ExportFile } from './runner';
import { ArchiveTooLargeError, StoredZipWriter } from './stored-zip';

const tooLarge = (message: string) => new JobFailure('EXPORT_TOO_LARGE', message);

/** A package that could not be imported again is refused here, not there. */
export async function* coursePackage(context: ExportContext): ExportFile {
  try {
    return yield* build(context);
  } catch (error) {
    throw error instanceof ArchiveTooLargeError ? tooLarge(error.message) : error;
  }
}

async function* build(context: ExportContext): ExportFile {
  const { ownerId, courseId, source, signal, progress } = context;
  const { stage, scenes } = source;
  const zip = new StoredZipWriter(IMPORT_PACKAGE_MAX_BYTES);
  const assets = await courseAssets(ownerId);
  const loaded = publicFiles(ownerId, signal);
  const mediaIndex: Record<string, MediaIndexEntry> = {};
  let missingMedia = 0;
  try {
    // The package has no place for the whiteboard of the course itself.
    const { entries } = enumerateAssetManifest({
      stage: { ...stage, whiteboard: undefined },
      scenes,
    });
    // What a page names by its address stays as it is.
    const stored = entries.filter(
      ({ kind, ref }) => kind !== 'pbl-project' && !isConcreteMediaAddress(ref),
    );
    // Speech loses its original address in the manifest, unlike a slide element.
    const spoken = new Set(
      scenes.flatMap(({ actions }) =>
        (actions ?? []).flatMap((action) => (action.type === 'speech' ? [action.audioId] : [])),
      ),
    );
    const audio = entries.filter(
      ({ kind, ref }) => kind === 'audio' && (!isConcreteMediaAddress(ref) || spoken.has(ref)),
    );
    const media = stored.filter(({ kind }) => kind !== 'audio');

    const found = new Map<string, { mime: string; bytes: number }>();
    for (const { ref } of stored) {
      const asset = await assets.identify(ref);
      if (!asset) continue;
      if (asset.bytes > ARCHIVE_LIMITS.fileBytes) throw tooLarge(`${ref} has ${asset.bytes} bytes`);
      found.set(ref, asset);
    }
    const totalBytes = [...found.values()].reduce((total, { bytes }) => total + bytes, 0);
    if (totalBytes > IMPORT_PACKAGE_MAX_BYTES) throw tooLarge(`The media has ${totalBytes} bytes`);
    let done = 0;
    const read = async (ref: string): Promise<Uint8Array<ArrayBuffer> | null> => {
      const asset = found.get(ref);
      if (!asset) return null;
      const bytes = await assets.read(ref);
      done += asset.bytes;
      // The rest is for the pages, which come after the media.
      await progress((0.9 * done) / Math.max(1, totalBytes));
      return bytes && bytes.byteLength > 0 ? (bytes as Uint8Array<ArrayBuffer>) : null;
    };

    const audioIdToPath = new Map<string, string>();
    for (const [index, { ref }] of audio.entries()) {
      const linked = isConcreteMediaAddress(ref);
      const bytes = linked ? null : await read(ref);
      const blob = bytes
        ? new Blob([bytes], { type: found.get(ref)!.mime })
        : linked
          ? await loaded.blob(ref).catch(() => null)
          : null;
      if (!blob?.size) continue;
      const sniffed = await sniffAudioBlob(blob);
      const { extension, mimeType } = canonicalArchiveMedia(
        'audio',
        sniffed ? { extension: sniffed } : { mimeType: blob.type },
      );
      const path = audioArchivePath(index, extension);
      audioIdToPath.set(ref, path);
      mediaIndex[path] = { type: 'audio', sourceRef: ref, format: extension, mimeType };
      yield* zip.file(path, bytes ?? new Uint8Array(await blob.arrayBuffer()));
    }

    const legacy = await collectLegacyAudioForExport(scenes, audioIdToPath, loaded.blob);
    for (const file of legacy.blobs) {
      mediaIndex[file.zipPath] = legacyAudioMediaIndexEntry(file);
      yield* zip.file(file.zipPath, new Uint8Array(await file.blob.arrayBuffer()));
    }
    for (const [index, { ref }] of audio.entries()) {
      if (audioIdToPath.has(ref) || legacy.fullyRescuedAudioIds.has(ref)) continue;
      missingMedia += 1;
      mediaIndex[audioArchivePath(index, 'mp3')] = { type: 'audio', sourceRef: ref, missing: true };
    }

    for (const [index, { ref }] of media.entries()) {
      const bytes = await read(ref);
      if (!bytes) {
        missingMedia += 1;
        continue;
      }
      const { mime } = found.get(ref)!;
      const kind = mime.startsWith('video/') ? 'video' : 'image';
      const { extension, mimeType } = canonicalArchiveMedia(kind, { mimeType: mime });
      const path = mediaArchivePath(index, extension);
      mediaIndex[path] = {
        type: 'generated',
        sourceRef: ref,
        mimeType,
        size: bytes.byteLength,
        prompt: '',
      };
      yield* zip.file(path, bytes);
    }

    const pages = interactivePages(ownerId, loaded, signal);
    const manifest: ClassroomManifest = await createClassroomManifest<SceneContent>(stage, scenes, {
      appVersion: packageJson.version,
      audioIdToPath,
      audioUrlToPath: legacy.audioUrlToPath,
      mediaIndex,
      async prepareSceneContent(content) {
        if (content.type !== 'interactive' || !content.html) return content;
        return { ...content, html: await pages.inline(content.html) };
      },
    });
    for (const [path, text] of await packageProjects(ownerId, courseId, manifest)) {
      yield* zip.file(path, Buffer.from(text));
    }
    const text = Buffer.from(JSON.stringify(manifest, null, 2));
    if (text.byteLength > ARCHIVE_LIMITS.manifestBytes) {
      throw tooLarge(`The pages have ${text.byteLength} bytes`);
    }
    yield* zip.file(MANIFEST_PATH, text);
    yield* zip.end();
    return { missingMedia, unavailableHosts: [...pages.unavailableHosts].sort() };
  } finally {
    loaded.close();
  }
}
