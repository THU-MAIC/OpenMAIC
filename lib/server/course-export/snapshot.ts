/**
 * The course as `ClassroomManifest` and the media files it names: what the
 * course package is made of, and the offline page reads.
 */
import { projectDesignForCopy } from '@/lib/pbl/v2/runtime/persisted-scene';
import { enumerateAssetManifest, isConcreteMediaAddress } from '@openmaic/dsl';
import { createClassroomManifest } from '@openmaic/exporter/zip';

import {
  audioArchivePath,
  collectLegacyAudioForExport,
  legacyAudioMediaIndexEntry,
  mediaArchivePath,
} from '@/lib/export/archive-media-files';
import type { ClassroomManifest, MediaIndexEntry } from '@/lib/export/classroom-zip-types';
import { isFencedScriptedPage } from '@/lib/interactive/scripted-page-fence';
import { sniffAudioContainer } from '@/lib/media/sniff-audio-container';
import type { SceneContent } from '@/lib/types/stage';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { canonicalArchiveMedia } from '@/lib/video-export/archive-media';
import packageJson from '@/package.json';

import type { CourseFile, CourseFiles } from './files';
import type { InteractivePages } from './interactive';
import type { ExportContext } from './runner';

export interface CourseSnapshot {
  manifest: ClassroomManifest;
  /** The files of `manifest.mediaIndex`, by path. */
  files: Map<string, CourseFile>;
  /** References of the course whose file is not there any more. */
  missing: Set<string>;
  /** Indices in `manifest.scenes` of interactive scenes whose authored HTML
   * carries the fence. Decided before asset processing injects content ahead
   * of the authored CSP meta. */
  fencedInteractive: ReadonlySet<number>;
}

export interface SnapshotOptions {
  /** With narration and slide clips; otherwise only what a page shows without playing. */
  playback: boolean;
}

export async function courseSnapshot(
  { source: { stage, scenes: sourceScenes }, signal }: ExportContext,
  course: CourseFiles,
  pages: InteractivePages,
  { playback }: SnapshotOptions,
): Promise<CourseSnapshot> {
  const scenes = sourceScenes.map(projectDesignForCopy);
  const files = new Map<string, CourseFile>();
  const missing = new Set<string>();
  const mediaIndex: Record<string, MediaIndexEntry> = {};
  // The manifest has no place for the whiteboard of the course itself.
  const { entries } = enumerateAssetManifest({
    stage: { ...stage, whiteboard: undefined },
    scenes,
  });
  // What a page names by its address stays as it is.
  const stored = entries.filter(
    ({ kind, ref }) => kind !== 'pbl-project' && !isConcreteMediaAddress(ref),
  );
  const spoken = new Set(
    scenes.flatMap(({ actions }) =>
      (actions ?? []).flatMap((action) => (action.type === 'speech' ? [action.audioId] : [])),
    ),
  );
  const audio = playback
    ? entries.filter(
        ({ kind, ref }) => kind === 'audio' && (spoken.has(ref) || !isConcreteMediaAddress(ref)),
      )
    : [];
  const media = stored.filter(({ kind }) => kind !== 'audio' && (playback || kind !== 'video'));

  const audioIdToPath = new Map<string, string>();
  const clips = await mapWithConcurrency(audio, 4, async ({ ref }) => {
    const file = await course.find(ref);
    if (!file) return null;
    // What the bytes are wins over the stored type, which can be wrong.
    const sniffed = sniffAudioContainer(await file.read());
    const label = sniffed ? { extension: sniffed } : { mimeType: file.mime };
    return { ref, file, ...canonicalArchiveMedia('audio', label) };
  });
  for (const [index, clip] of clips.entries()) {
    if (!clip) continue;
    const { ref, file, extension, mimeType } = clip;
    const path = audioArchivePath(index, extension);
    audioIdToPath.set(ref, path);
    files.set(path, file);
    mediaIndex[path] = { type: 'audio', sourceRef: ref, format: extension, mimeType };
  }
  const legacy = await collectLegacyAudioForExport(playback ? scenes : [], audioIdToPath, (url) =>
    course.find(url),
  );
  for (const clip of legacy.files) {
    files.set(clip.zipPath, clip.file);
    mediaIndex[clip.zipPath] = legacyAudioMediaIndexEntry(clip);
  }
  for (const [index, { ref }] of audio.entries()) {
    if (audioIdToPath.has(ref) || legacy.fullyRescuedAudioIds.has(ref)) continue;
    missing.add(ref);
    mediaIndex[audioArchivePath(index, 'mp3')] = { type: 'audio', sourceRef: ref, missing: true };
  }

  for (const [index, { ref, kind: named }] of media.entries()) {
    const file = await course.find(ref);
    if (!file) {
      missing.add(ref);
      continue;
    }
    // Where the type says neither, what the course uses it as.
    const isVideo = /^(image|video)\//.test(file.mime)
      ? file.mime.startsWith('video/')
      : named === 'video';
    const kind = isVideo ? 'video' : 'image';
    const { extension, mimeType } = canonicalArchiveMedia(kind, { mimeType: file.mime });
    const path = mediaArchivePath(index, extension);
    files.set(path, file);
    mediaIndex[path] = {
      type: 'generated',
      sourceRef: ref,
      mimeType,
      size: file.bytes,
      prompt: '',
    };
  }
  signal.throwIfAborted();

  const fencedInteractive = new Set(
    scenes.flatMap((scene, index) =>
      scene.content.type === 'interactive' &&
      scene.content.html &&
      isFencedScriptedPage(scene.content.html)
        ? [index]
        : [],
    ),
  );
  const manifest: ClassroomManifest = await createClassroomManifest<SceneContent>(stage, scenes, {
    appVersion: packageJson.version,
    audioIdToPath,
    audioUrlToPath: legacy.audioUrlToPath,
    mediaIndex,
    async prepareSceneContent(content) {
      if (content.type !== 'interactive' || !content.html) return content;
      return { ...content, html: await pages.inline(content.html, { skipMedia: !playback }) };
    },
  });
  return { manifest, files, missing, fencedInteractive };
}
