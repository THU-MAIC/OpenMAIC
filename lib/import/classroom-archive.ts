/**
 * How a course package (`.maic.zip`) becomes a course: which bytes it names,
 * and how its references are rewritten to the ids they are stored under. It
 * stores nothing itself; the caller does
 * (`lib/server/course-import/import.ts`).
 */
import { projectDesignForCopy } from '@/lib/pbl/v2/runtime/persisted-scene';
import { isConcreteMediaAddress, stripImportedSizing } from '@openmaic/dsl';
import type { Slide } from '@openmaic/dsl';

import { canonicalizeLegacyScene } from '@/lib/document-store/canonicalize';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import {
  agentConfigFromManifest,
  type ClassroomManifest,
  type ManifestAction,
  type ManifestScene,
  type MediaIndexEntry,
} from '@/lib/export/classroom-zip-types';
import { isGeneratedMediaPlaceholder } from '@/lib/media/media-ref';
import type { Action } from '@/lib/types/action';
import type { Stage } from '@/lib/types/stage';

/** A file of a package that the course uses, by its path in the package. */
export interface ImportedAsset {
  readonly path: string;
  readonly mimeType: string;
  readonly kind: 'audio' | 'image' | 'video' | 'poster';
  readonly durationSeconds?: number;
}

/** Whether the package holds a file with this path. */
export type HasFile = (path: string) => boolean;

/** Returns the stored asset id or an inline image data URI for the course. */
export type StoreImportedAsset = (asset: ImportedAsset) => Promise<string>;

export interface ImportedMediaMappings {
  readonly refToNewId: ReadonlyMap<string, string>;
  readonly posterRefToNewId: ReadonlyMap<string, string>;
  readonly posterByMediaRef: ReadonlyMap<string, string>;
}

export interface ImportedAudioMappings {
  readonly pathToId: ReadonlyMap<string, string>;
  readonly sourceRefToId: ReadonlyMap<string, string>;
}

/** Content type the importer writes for serialized narration metadata. */
export function importedAudioContentType(
  meta: Pick<MediaIndexEntry, 'mimeType' | 'format'>,
): string {
  return meta.mimeType || `audio/${meta.format || 'mp3'}`;
}

type ImportedRefMapping = ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;

function mappedString(mapping: ImportedRefMapping, key: string): string | undefined {
  const value =
    mapping instanceof Map
      ? mapping.get(key)
      : Object.hasOwn(mapping, key)
        ? (mapping as Readonly<Record<string, unknown>>)[key]
        : undefined;
  return typeof value === 'string' ? value : undefined;
}

function rewriteImportedMediaRef(value: unknown, mapped: string | undefined): string | undefined {
  if (mapped) return mapped;
  if (typeof value !== 'string') return undefined;
  if (isConcreteMediaAddress(value) || isGeneratedMediaPlaceholder(value)) return value;
  return undefined;
}

function mediaPathSuffix(mimeType: string | undefined): string | undefined {
  const subtype = mimeType?.split('/')[1];
  return subtype ? `.${subtype}` : undefined;
}

export function mediaRefFromZipPath(zipPath: string, mimeType?: string): string {
  const relative = zipPath.startsWith('media/') ? zipPath.slice('media/'.length) : zipPath;
  const suffix = mediaPathSuffix(mimeType);
  if (suffix && relative.endsWith(suffix)) return relative.slice(0, -suffix.length);
  const slash = relative.lastIndexOf('/');
  const dot = relative.lastIndexOf('.');
  return dot > slash ? relative.slice(0, dot) : relative;
}

function siblingPosterZipPath(zipPath: string, mimeType?: string): string {
  const suffix = mediaPathSuffix(mimeType);
  if (suffix && zipPath.endsWith(suffix)) return `${zipPath.slice(0, -suffix.length)}.poster.jpg`;
  return zipPath.replace(/\.[^/]+$/, '.poster.jpg');
}

function sceneSlides(scene: ManifestScene): Slide[] {
  const slides: Slide[] = [];
  if (scene.content.type === 'slide') slides.push(scene.content.canvas);
  slides.push(...(scene.whiteboards ?? []));
  return slides;
}

/** The posters the slides give each video, by the video's refs. */
function posterRefsByMedia(manifest: ClassroomManifest): Map<string, Set<string>> {
  const byMedia = new Map<string, Set<string>>();
  for (const scene of manifest.scenes) {
    for (const slide of sceneSlides(scene)) {
      for (const element of slide.elements) {
        if (element.type !== 'video' || !element.poster) continue;
        for (const ref of [element.src, element.mediaRef]) {
          if (!ref) continue;
          const posters = byMedia.get(ref) ?? new Set();
          byMedia.set(ref, posters.add(element.poster));
        }
      }
    }
  }
  return byMedia;
}

export function rewriteImportedSlideMediaRefs(
  slide: Slide,
  mappings: ImportedMediaMappings,
  audioRefToNewId: ImportedRefMapping = new Map(),
): Slide {
  const background =
    slide.background?.type === 'image' && slide.background.image
      ? {
          ...slide.background,
          image: {
            ...slide.background.image,
            src:
              rewriteImportedMediaRef(
                slide.background.image.src,
                mappedString(mappings.refToNewId, slide.background.image.src),
              ) ?? '',
          },
        }
      : slide.background;
  return {
    ...slide,
    background,
    elements: slide.elements.map((source) => {
      // Only object entries can carry sizing metadata in a legacy ZIP.
      const element =
        typeof source === 'object' && source !== null ? stripImportedSizing(source) : source;
      if (element.type === 'image') {
        const src =
          rewriteImportedMediaRef(element.src, mappedString(mappings.refToNewId, element.src)) ??
          '';
        return src === element.src ? element : { ...element, src };
      }
      if (element.type === 'audio') {
        const src =
          rewriteImportedMediaRef(element.src, mappedString(audioRefToNewId, element.src)) ?? '';
        return src === element.src ? element : { ...element, src };
      }
      if (element.type !== 'video') return element;
      const oldMediaRef = element.mediaRef || element.src || '';
      const src = element.src
        ? (rewriteImportedMediaRef(element.src, mappedString(mappings.refToNewId, element.src)) ??
          '')
        : undefined;
      const mediaRef = element.mediaRef
        ? rewriteImportedMediaRef(
            element.mediaRef,
            mappedString(mappings.refToNewId, element.mediaRef),
          )
        : undefined;
      const poster = element.poster
        ? rewriteImportedMediaRef(
            element.poster,
            mappedString(mappings.posterRefToNewId, element.poster) ??
              mappedString(mappings.refToNewId, element.poster),
          )
        : mappedString(mappings.posterByMediaRef, oldMediaRef);
      const rewritten = { ...element, ...(src !== undefined ? { src } : {}) };
      if (mediaRef) rewritten.mediaRef = mediaRef;
      else delete rewritten.mediaRef;
      if (poster) rewritten.poster = poster;
      else delete rewritten.poster;
      return rewritten;
    }),
  };
}

export function rewriteImportedVideoManifest(
  manifest: Stage['videoManifest'],
  mappings: ImportedMediaMappings,
): Stage['videoManifest'] {
  if (!manifest) return manifest;
  return Object.fromEntries(
    Object.entries(manifest).flatMap(([ref, entry]) => {
      const rewritten = rewriteImportedMediaRef(ref, mappedString(mappings.refToNewId, ref));
      return rewritten ? [[rewritten, entry] as const] : [];
    }),
  );
}

/** A field of the media index, which is whatever the package says it is. */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** The index entries whose bytes are in the package, with fields of the types they should have. */
function indexedFiles(
  hasFile: HasFile,
  manifest: ClassroomManifest,
): Array<[path: string, meta: MediaIndexEntry]> {
  return Object.entries(manifest.mediaIndex ?? {}).flatMap(([path, meta]) => {
    if (!meta || typeof meta !== 'object' || meta.missing || !hasFile(path)) return [];
    const { duration } = meta;
    const checked: MediaIndexEntry = {
      type: meta.type,
      sourceRef: text(meta.sourceRef),
      mimeType: text(meta.mimeType),
      format: text(meta.format),
      ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0
        ? { duration }
        : {}),
    };
    return [[path, checked] as [string, MediaIndexEntry]];
  });
}

/** Store the narration and the slides' audio. */
export async function storeImportedAudio(
  hasFile: HasFile,
  manifest: ClassroomManifest,
  store: StoreImportedAsset,
): Promise<ImportedAudioMappings> {
  const pathToId = new Map<string, string>();
  const sourceRefToId = new Map<string, string>();
  // Sorting makes malformed duplicate-sourceRef handling independent of JSON
  // object insertion order: the lexicographically first ZIP path owns the
  // source-ref alias, while every genuine ZIP path remains addressable.
  const entries = indexedFiles(hasFile, manifest).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [path, meta] of entries) {
    if (meta.type !== 'audio') continue;
    const id = await store({
      path,
      mimeType: importedAudioContentType(meta),
      kind: 'audio',
      ...(meta.duration === undefined ? {} : { durationSeconds: meta.duration }),
    });
    pathToId.set(path, id);
    const relativePath = path.startsWith('audio/') ? path.slice('audio/'.length) : path;
    const formatSuffix = meta.format ? `.${meta.format}` : undefined;
    const sourceRef =
      meta.sourceRef ??
      (formatSuffix && relativePath.endsWith(formatSuffix)
        ? relativePath.slice(0, -formatSuffix.length)
        : relativePath.replace(/\.[^/.]+$/, ''));
    if (!sourceRefToId.has(sourceRef)) sourceRefToId.set(sourceRef, id);
  }
  return { pathToId, sourceRefToId };
}

/** Store the images and videos, one at a time, and the videos' posters. */
export async function storeImportedMedia(
  hasFile: HasFile,
  manifest: ClassroomManifest,
  store: StoreImportedAsset,
): Promise<ImportedMediaMappings> {
  const refToNewId = new Map<string, string>();
  const posterRefToNewId = new Map<string, string>();
  const posterByMediaRef = new Map<string, string>();
  const posters: Array<{ videoRef: string; path: string }> = [];

  for (const [path, meta] of indexedFiles(hasFile, manifest)) {
    if (meta.type !== 'generated' && meta.type !== 'image') continue;
    const ref = meta.sourceRef ?? mediaRefFromZipPath(path, meta.mimeType);
    const mimeType = meta.mimeType || 'image/jpeg';
    const kind = importedMediaKind(mimeType);
    refToNewId.set(ref, await store({ path, mimeType, kind }));
    const posterPath = siblingPosterZipPath(path, meta.mimeType);
    if (kind === 'video' && hasFile(posterPath)) posters.push({ videoRef: ref, path: posterPath });
  }

  // A modern ZIP can contain both the video's legacy sibling poster and the
  // poster's own mediaIndex entry. Reuse that entry's freshly allocated id;
  // only older ZIPs need an extra allocation for the sibling poster bytes.
  const posterRefsOf = posterRefsByMedia(manifest);
  for (const { videoRef, path } of posters) {
    const posterRefs = [...(posterRefsOf.get(videoRef) ?? [])];
    const posterId =
      posterRefs.map((ref) => refToNewId.get(ref)).find((id) => id !== undefined) ??
      (await store({ path, mimeType: 'image/jpeg', kind: 'poster' }));
    posterByMediaRef.set(videoRef, posterId);
    for (const ref of posterRefs) posterRefToNewId.set(ref, posterId);
  }
  return { refToNewId, posterRefToNewId, posterByMediaRef };
}

/**
 * The `order` each manifest scene is imported with, by manifest index. A package
 * may number its scenes from 0, but a course numbers its pages from 1:
 * `/scenes/<n>`, the generator and every page tool match `order` against that
 * page number. Scenes keep the package's relative order.
 */
export function importedSceneOrders(scenes: readonly ManifestScene[]): number[] {
  const ranked = scenes
    .map((scene, index) => ({ index, order: scene.order ?? index }))
    .sort((a, b) => a.order - b.order || a.index - b.index);
  const orders = new Array<number>(scenes.length);
  ranked.forEach(({ index }, position) => {
    orders[index] = position + 1;
  });
  return orders;
}

/** Classification used for imported generated media after export normalization. */
export function importedMediaKind(mimeType: string): 'image' | 'video' {
  return mimeType.startsWith('video/') ? 'video' : 'image';
}

interface RewriteManifestActionOptions {
  agentIds?: string[];
  fallbackDiscussionAgentIndex?: number;
}

export function rewriteAudioRefsToIds(
  actions: ManifestAction[],
  audioRefMap: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>,
  options: RewriteManifestActionOptions = {},
): Action[] {
  return actions.map((action) => {
    if (action.type === 'speech' && 'audioRef' in action) {
      const { audioRef, ...rest } = action;
      const mapped =
        typeof audioRef === 'string'
          ? audioRefMap instanceof Map
            ? audioRefMap.get(audioRef)
            : Object.hasOwn(audioRefMap, audioRef)
              ? (audioRefMap as Readonly<Record<string, unknown>>)[audioRef]
              : undefined
          : undefined;
      const audioId = typeof mapped === 'string' ? mapped : undefined;
      return {
        ...rest,
        ...(audioId ? { audioId } : {}),
      } as Action;
    }
    if (action.type === 'discussion') {
      const {
        agentIndex,
        agentId: legacyAgentId,
        ...rest
      } = action as ManifestAction & { type: 'discussion'; agentIndex?: number; agentId?: string };
      const indexedAgentId =
        typeof agentIndex === 'number' ? options.agentIds?.[agentIndex] : undefined;
      const preservedLegacyAgentId =
        legacyAgentId && (!options.agentIds?.length || options.agentIds.includes(legacyAgentId))
          ? legacyAgentId
          : undefined;
      const fallbackAgentId =
        typeof options.fallbackDiscussionAgentIndex === 'number'
          ? options.agentIds?.[options.fallbackDiscussionAgentIndex]
          : undefined;

      return {
        ...rest,
        ...(indexedAgentId || preservedLegacyAgentId || fallbackAgentId
          ? { agentId: indexedAgentId || preservedLegacyAgentId || fallbackAgentId }
          : {}),
      } as Action;
    }
    return action as Action;
  });
}

/** The course the package holds, under `courseId`, with its references rewritten. */
export function importedDocument(
  manifest: ClassroomManifest,
  {
    courseId,
    newId,
    now,
    audio,
    media,
  }: {
    courseId: string;
    newId: () => string;
    now: number;
    audio: ImportedAudioMappings;
    media: ImportedMediaMappings;
  },
): AppDocument {
  const agents = manifest.agents ?? [];
  const agentIds = agents.map(newId);
  const student = agents.findIndex((agent) => agent.role === 'student');
  const nonTeacher = agents.findIndex((agent) => agent.role !== 'teacher');
  const fallbackDiscussionAgentIndex = [student, nonTeacher].find((index) => index >= 0);
  const orders = importedSceneOrders(manifest.scenes);
  const rewritten = (slide: Slide) =>
    rewriteImportedSlideMediaRefs(slide, media, audio.sourceRefToId);
  const { stage } = manifest;

  return {
    stage: {
      id: courseId,
      name: stage.name || 'Imported Classroom',
      description: stage.description,
      languageDirective: stage.language,
      style: stage.style,
      createdAt: stage.createdAt || now,
      updatedAt: now,
      agentIds: agentIds.length > 0 ? agentIds : undefined,
      ...(stage.videoManifest
        ? { videoManifest: rewriteImportedVideoManifest(stage.videoManifest, media) }
        : {}),
      // The stage document is the single source of truth for generated agents
      // (voice included), so the roster needs no side-table writes.
      ...(agents.length > 0
        ? {
            generatedAgentConfigs: agents.map((agent, index) =>
              agentConfigFromManifest(agent, agentIds[index]!),
            ),
          }
        : {}),
    },
    scenes: manifest.scenes
      .map((scene, index) =>
        canonicalizeLegacyScene({
          id: newId(),
          stageId: courseId,
          title: scene.title,
          order: orders[index]!,
          content:
            scene.content.type === 'slide'
              ? { ...scene.content, canvas: rewritten(scene.content.canvas) }
              : scene.content,
          actions: scene.actions
            ? rewriteAudioRefsToIds(scene.actions, audio.pathToId, {
                agentIds,
                fallbackDiscussionAgentIndex,
              })
            : undefined,
          whiteboards: scene.whiteboards?.map(rewritten),
          multiAgent: scene.multiAgent?.enabled
            ? {
                enabled: true,
                agentIds: (scene.multiAgent.agentIndices ?? [])
                  .map((agent) => agentIds[agent])
                  .filter(Boolean),
                directorPrompt: scene.multiAgent.directorPrompt,
              }
            : undefined,
          createdAt: now,
          updatedAt: now,
        }),
      )
      .map(projectDesignForCopy),
    // The pages of the package are the whole course: nothing generates any more.
    outline: { outlines: [], generationComplete: true, createdAt: now, updatedAt: now },
  };
}
