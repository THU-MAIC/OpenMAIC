'use client';

import {
  CLASSROOM_ZIP_FORMAT_VERSION,
  manifestAgentFromConfig,
  type ClassroomManifest,
  type ManifestStage,
  type ManifestAgent,
  type ManifestScene,
  type MediaIndexEntry,
} from './classroom-zip-types';
import {
  collectAudioFiles,
  collectedAudioMediaIndexEntry,
  collectedMediaIndexEntry,
  collectMediaFiles,
  collectVideoPosters,
  actionsToManifest,
} from './classroom-zip-utils';
import {
  audioArchivePath,
  collectLegacyAudioForExport,
  legacyAudioMediaIndexEntry,
} from './archive-media-files';
import { fetchMediaUrl } from '@/lib/media/fetch-media-url';
import { buildStageAssetManifest } from '@/lib/media/asset-manifest';
import {
  inlineExportHtmlAssets,
  createAssetFetcher,
  type InlineOptions,
  type InlineReport,
} from './inline-assets';
import { createProxiedFetch } from './proxied-fetch';
import type { SceneContent, Scene, Stage } from '@/lib/types/stage';
import { preparePBLScenesForDocumentPersistence } from '@/lib/pbl/v2/runtime/document-persistence';
import { accessDocument, type DocumentMigrationDeps } from '@/lib/document-store';

export async function inlineSceneContent(
  content: SceneContent,
  options?: InlineOptions,
  useSdk = true,
): Promise<{ content: SceneContent; report: InlineReport }> {
  if (content?.type !== 'interactive' || !('html' in content) || !content.html) {
    return { content, report: { inlined: [], failed: [] } };
  }
  const { html, report } = await inlineExportHtmlAssets(content.html, options, useSdk);
  return { content: { ...content, html }, report };
}

/**
 * One consistent export snapshot of a classroom: the portable manifest plus
 * the bytes of every payload it names. Both the `.maic.zip` archive and the
 * standalone HTML export are serialized from this one structure, so the two
 * formats cannot drift apart.
 */
export interface ClassroomExportSnapshot {
  manifest: ClassroomManifest;
  /**
   * Archive path → bytes, for every collected payload (narration, generated
   * media, and generated-video posters). Keys match `manifest.mediaIndex`,
   * except the archive paths of captured video posters.
   */
  files: Map<string, Blob>;
  /** Video source ref → the poster frame captured for that video, when one exists. */
  videoPosters: Map<string, Blob>;
  /** Stage name as the authoritative document holds it. */
  stageName: string;
  inlineFailures: InlineReport['failed'];
  missingAudioCount: number;
}

/** What a snapshot collects; every payload is collected by default. */
export interface ClassroomExportSnapshotOptions {
  useExporterSdk?: boolean;
  /** Collect narration audio: stored rows and legacy audio URLs. */
  audio?: boolean;
  /**
   * Collect video bytes. When false, generated videos contribute only the
   * poster frame captured for them; posters referenced by elements are images
   * and are always collected.
   */
  videoBytes?: boolean;
  /**
   * Collect the bytes of slide audio elements. When false, only narration
   * (speech audio) is collected and counted; formats that cannot play audio
   * elements skip them.
   */
  audioElements?: boolean;
  /**
   * Fetch the audio and video sources of interactive pages while inlining
   * their assets. When false, those sources are left as they are.
   */
  interactiveMedia?: boolean;
}

/** File-system-safe base name for an exported classroom. */
export function classroomExportBaseName(stageName: string): string {
  return stageName.replace(/[\\/:*?"<>|]/g, '_') || 'classroom';
}

/**
 * Build one consistent classroom export snapshot.
 *
 * The authoritative document is accessed FIRST: lazy conversion runs there
 * and persists the allocated ids before anything else reads the media rows.
 * The manifest is then built from the working state (the user's intentional
 * unsaved edits) with its legacy references converted in-memory. Because the
 * durable document was converted first, every reference the working state
 * shares with it reuses the same allocated id, so the export carries exactly
 * the rows media collection sees -- a manifest that named the old handles
 * while the payloads were keyed by freshly allocated ids would be unusable.
 *
 * Conversion is best-effort on the export path: a failure rolls back the
 * pass's fresh allocations and falls back to the accessed document snapshot,
 * which is always reference-consistent with the media rows.
 *
 * @param deps Document-store dependencies; production callers omit them and
 * the lazy client store is used. Injectable so tests can pin the boundary.
 * @param options Payloads to leave out, for formats that do not carry them.
 * The manifest then names no path for them (skipped narration is not reported
 * missing either).
 */
export async function buildClassroomExportSnapshot(
  stage: Stage,
  scenes: Scene[],
  deps: DocumentMigrationDeps = {},
  options: ClassroomExportSnapshotOptions = {},
): Promise<ClassroomExportSnapshot> {
  const includeAudio = options.audio !== false;
  const includeVideoBytes = options.videoBytes !== false;
  const includeAudioElements = options.audioElements !== false;
  const inlineMedia = options.interactiveMedia !== false;

  // 1. Access the authoritative document and prepare the working scenes.
  const [freshDocument, documentScenes] = await Promise.all([
    accessDocument(stage.id, deps),
    preparePBLScenesForDocumentPersistence(stage.id, scenes),
  ]);
  const latestName = freshDocument.document?.stage.name || stage.name;

  const exportStage = stage;
  const exportScenes = documentScenes;

  let missingAudioCount = 0;
  const aggregateReport: InlineReport = { inlined: [], failed: [] };

  // 3. Collect the roster from the in-memory stage (single source of truth;
  // the in-memory stage already carries any lazily migrated voice fields).
  const agentConfigs = exportStage.generatedAgentConfigs ?? stage.generatedAgentConfigs ?? [];

  // 4. Enumerate exactly the references in the converted export snapshot.
  // Both collectors take their reference sets from this manifest, so orphan
  // compatibility rows do not ride into the archive.
  // Classroom ZIP v1 has never serialized Stage.whiteboard. Exclude those
  // refs here: archiving their bytes would create an unreconstructable,
  // permanently orphaned payload on import. Scene whiteboards remain part of
  // the portable manifest and are still collected.
  const assetManifest = await buildStageAssetManifest(exportStage, exportScenes, stage.id, {
    includeStageWhiteboard: false,
  });
  const speechAudioRefs = new Set(
    exportScenes.flatMap((scene) =>
      (scene.actions ?? []).flatMap((action) =>
        action.type === 'speech' && action.audioId ? [action.audioId] : [],
      ),
    ),
  );
  const audioEntries = includeAudio
    ? assetManifest.entries.filter(
        (entry) =>
          entry.kind === 'audio' && (includeAudioElements || speechAudioRefs.has(entry.ref)),
      )
    : [];
  const mediaEntries = assetManifest.entries.filter(
    (entry) =>
      entry.kind !== 'audio' &&
      entry.kind !== 'pbl-project' &&
      (includeVideoBytes || entry.kind !== 'video'),
  );
  const posterOnlyVideoEntries = includeVideoBytes
    ? []
    : assetManifest.entries.filter((entry) => entry.kind === 'video');

  // 5. Collect referenced audio and generated media.
  const audioFiles = includeAudio ? await collectAudioFiles(audioEntries) : [];
  const mediaFiles = await collectMediaFiles(stage.id, mediaEntries);
  const posterOnlyVideos = includeVideoBytes
    ? []
    : await collectVideoPosters(stage.id, posterOnlyVideoEntries);

  // 6. Build audioId → zipPath mapping for manifest
  const audioIdToPath = new Map<string, string>();
  for (const af of audioFiles) {
    audioIdToPath.set(af.record.id, af.zipPath);
  }

  // 6b. Fetch legacy audio URLs that no local row backs. An unconverted
  // document can carry narration only as an audioUrl; the field itself
  // never enters the manifest, so its bytes must.
  const {
    audioUrlToPath,
    blobs: legacyAudioBlobs,
    fullyRescuedAudioIds,
  } = includeAudio
    ? await collectLegacyAudioForExport(exportScenes, audioIdToPath, async (url) => {
        const response = await fetchMediaUrl(url, 15_000);
        return response.ok ? response.blob() : null;
      })
    : {
        audioUrlToPath: new Map<string, string>(),
        blobs: [],
        fullyRescuedAudioIds: new Set<string>(),
      };

  const sharedFetcher = createAssetFetcher({ fetchImpl: createProxiedFetch() });
  const prepareSceneContent = async (sceneContent: SceneContent) => {
    const { content, report } = await inlineSceneContent(
      sceneContent,
      { fetcher: sharedFetcher, skipMedia: !inlineMedia },
      options.useExporterSdk,
    );
    for (const url of report.inlined)
      if (!aggregateReport.inlined.includes(url)) aggregateReport.inlined.push(url);
    for (const failure of report.failed)
      if (!aggregateReport.failed.some((existing) => existing.url === failure.url))
        aggregateReport.failed.push(failure);
    return content;
  };

  // 8. Build mediaIndex
  const mediaIndexEntries: Array<[string, MediaIndexEntry]> = [];

  for (const af of audioFiles) {
    mediaIndexEntries.push([af.zipPath, collectedAudioMediaIndexEntry(af)]);
  }
  for (const legacy of legacyAudioBlobs) {
    mediaIndexEntries.push([legacy.zipPath, legacyAudioMediaIndexEntry(legacy)]);
  }
  for (const mf of mediaFiles) {
    mediaIndexEntries.push([mf.zipPath, collectedMediaIndexEntry(mf)]);
  }

  // Referenced audio whose bytes resolved nowhere is reported as missing.
  // Legacy audioUrl-only narration is outside the standardized manifest and
  // is handled by collectLegacyAudioForExport above.
  for (const [index, entry] of audioEntries.entries()) {
    if (!audioIdToPath.has(entry.ref) && !fullyRescuedAudioIds.has(entry.ref)) {
      missingAudioCount += 1;
      mediaIndexEntries.push([
        audioArchivePath(index, 'mp3'),
        {
          type: 'audio',
          sourceRef: entry.ref,
          missing: true,
        },
      ]);
    }
  }
  const mediaIndex = Object.fromEntries(mediaIndexEntries);

  // 9. Assemble manifest
  const appVersion = process.env.npm_package_version || '0.0.0';
  let manifest: ClassroomManifest;
  if (options.useExporterSdk !== false) {
    const { createClassroomManifest } = await import('@openmaic/exporter/zip');
    manifest = await createClassroomManifest<SceneContent>(
      { ...exportStage, name: latestName },
      exportScenes,
      { appVersion, audioIdToPath, audioUrlToPath, mediaIndex, prepareSceneContent },
    );
  } else {
    const manifestStage: ManifestStage = {
      name: latestName,
      description: exportStage.description,
      language: exportStage.languageDirective,
      style: exportStage.style,
      videoManifest: exportStage.videoManifest,
      createdAt: exportStage.createdAt,
      updatedAt: exportStage.updatedAt,
    };
    const manifestAgents: ManifestAgent[] = agentConfigs.map(manifestAgentFromConfig);
    const agentIdToIndex = new Map(agentConfigs.map((agent, index) => [agent.id, index]));
    const manifestScenes: ManifestScene[] = await Promise.all(
      exportScenes.map(async (scene) => ({
        type: scene.type,
        title: scene.title,
        order: scene.order,
        content: await prepareSceneContent(scene.content),
        actions: scene.actions
          ? actionsToManifest(scene.actions, audioIdToPath, agentIdToIndex, audioUrlToPath)
          : undefined,
        whiteboards: scene.whiteboards,
        ...(scene.multiAgent?.enabled
          ? {
              multiAgent: {
                enabled: true,
                agentIndices: (scene.multiAgent.agentIds ?? [])
                  .map((id) => agentIdToIndex.get(id))
                  .filter((index): index is number => index !== undefined),
                directorPrompt: scene.multiAgent.directorPrompt,
              },
            }
          : {}),
      })),
    );
    manifest = {
      formatVersion: CLASSROOM_ZIP_FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      appVersion,
      stage: manifestStage,
      agents: manifestAgents,
      scenes: manifestScenes,
      mediaIndex,
    };
  }

  // 10. Gather the payload bytes
  const files = new Map<string, Blob>();
  const videoPosters = new Map<string, Blob>();
  for (const af of audioFiles) {
    files.set(af.zipPath, af.record.blob);
  }
  for (const legacy of legacyAudioBlobs) {
    files.set(legacy.zipPath, legacy.blob);
  }
  for (const mf of mediaFiles) {
    files.set(mf.zipPath, mf.record.blob);
    if (mf.record.poster) {
      files.set(mf.posterZipPath, mf.record.poster);
      videoPosters.set(mf.sourceRef, mf.record.poster);
    }
  }
  for (const video of posterOnlyVideos) {
    videoPosters.set(video.sourceRef, video.poster);
  }

  return {
    manifest,
    files,
    videoPosters,
    stageName: latestName,
    inlineFailures: aggregateReport.failed,
    missingAudioCount,
  };
}
