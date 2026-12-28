/**
 * Turn a claimed import's file, a course package or a PowerPoint file, into a
 * course.
 *
 * Everything of a package that can be judged is judged before the first file is
 * stored: the archive's directory, the manifest, the projects, and the course
 * they would make. Then the files are stored one at a time, and the course is created in
 * the transaction that ends the job, so there is one course or none, however
 * often the import is interrupted. Files stored for a course that never came
 * are referred to by nothing, and the asset collector takes them back.
 */
import { slideMediaSlotDescriptors } from '@openmaic/dsl';
import { nanoid } from 'nanoid';

import {
  importPptxLocally,
  MAX_EMBEDDED_MEDIA_BYTES,
  UnreadableFileError,
} from '@/lib/document/local-parser/run';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import { toDataUri } from '@/lib/export/inline-assets-shared';
import {
  importedDocument,
  storeImportedAudio,
  storeImportedMedia,
  type ImportedAsset,
  type StoreImportedAsset,
} from '@/lib/import/classroom-archive';
import { slidesToScenes, titleFromSlide } from '@/lib/import/slides-to-scenes';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { resolveAssetPendingTtlMs } from '@/lib/persistence/asset-pending-ttl';
import { getBackgroundDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { isPptxMaterial } from '@/lib/server/agent-runtime/pptx-mime';
import { MaterialExtractionError } from '@/lib/server/material-extraction/errors';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { readRenderPart, renderJobBytes } from '@/lib/server/render-queue/bytes';
import { JobLeaseLostError } from '@/lib/server/render-queue/job-errors';
import {
  heartbeatRenderJob,
  recordStoredAsset,
  renderQueuePersistence,
  resumeStoredAssets,
  succeedRenderJob,
  type ClaimedRenderJob,
  type Queryable,
  type RenderJobPart,
} from '@/lib/server/render-queue/store';
import {
  AssetStorageFullError,
  storeGeneratedAssetOrThrow,
} from '@/lib/server/store-generated-asset';
import { RENDER_PART_BYTES } from '@/runtime/contract/schema/imports';

import { MANIFEST_PATH, openPackageArchive, type PackageArchive, type ReadRange } from './archive';
import { ImportFailure, PackageUnavailableError } from './failure';
import { installCourseProjects, readCourseProjects } from './projects';

/** Read the stored parts by offset. A file is read from start to end, so two parts are kept. */
async function partReader(jobId: string, parts: readonly RenderJobPart[]): Promise<ReadRange> {
  const { pool } = await renderQueuePersistence();
  const store = await renderJobBytes(pool, jobId, 'input');
  const kept = new Map<number, Promise<Uint8Array>>();
  return async (start, end) => {
    const index = Math.floor(start / RENDER_PART_BYTES);
    const part = kept.get(index) ?? readRenderPart(store, parts[index]!);
    kept.delete(index);
    kept.set(index, part);
    const [oldest] = kept.keys();
    if (kept.size > 2) kept.delete(oldest!);
    const from = start - index * RENDER_PART_BYTES;
    return (await part).subarray(from, from + end - start);
  };
}

/**
 * Run `read`, which works on nothing but the package. What it stumbles over is
 * the package's fault, unless the bytes could not be read.
 */
async function judge<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ImportFailure || error instanceof PackageUnavailableError) throw error;
    throw new ImportFailure(
      'IMPORT_INVALID_COURSE',
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function readManifest(archive: PackageArchive): Promise<ClassroomManifest> {
  if (!archive.files.has(MANIFEST_PATH)) {
    throw new ImportFailure('IMPORT_INVALID_PACKAGE', `There is no ${MANIFEST_PATH}`);
  }
  const bytes = await archive.read(MANIFEST_PATH);
  return judge(() => {
    const manifest = JSON.parse(new TextDecoder().decode(bytes)) as ClassroomManifest;
    if (!manifest?.stage || !Array.isArray(manifest.scenes)) {
      throw new Error('The manifest describes no course');
    }
    return manifest;
  });
}

/** Build the course, storing its files with `store`. */
async function buildCourse(
  archive: PackageArchive,
  manifest: ClassroomManifest,
  courseId: string,
  store: StoreImportedAsset,
): Promise<AppDocument> {
  const hasFile = (path: string) => archive.files.has(path);
  const audio = await storeImportedAudio(hasFile, manifest, store);
  const media = await storeImportedMedia(hasFile, manifest, store);
  return importedDocument(manifest, {
    courseId,
    newId: () => nanoid(),
    now: Date.now(),
    audio,
    media,
  });
}

/** Check the course and measure both the files and the copies an inline SVG would add. */
async function rehearse(archive: PackageArchive, manifest: ClassroomManifest, courseId: string) {
  const used = new Map<string, number>();
  const svgPaths = new Map<string, string>();
  const course = await buildCourse(
    archive,
    manifest,
    courseId,
    async ({ path, kind, mimeType }) => {
      used.set(path, archive.files.get(path)!);
      const id = nanoid();
      if (kind === 'image' && mimeType === 'image/svg+xml') svgPaths.set(id, path);
      return id;
    },
  );
  checkCourse(course);

  // The saved JSON repeats the data URI at every rewritten reference, even across slides.
  const svgBytes = new Map<string, number>();
  const count = (ref: string | undefined) => {
    const path = ref && svgPaths.get(ref);
    if (path) svgBytes.set(path, (svgBytes.get(path) ?? 0) + used.get(path)!);
  };
  if (svgPaths.size) {
    for (const scene of course.scenes) {
      const slides = scene.content.type === 'slide' ? [scene.content.canvas] : [];
      for (const slide of [...slides, ...(scene.whiteboards ?? [])]) {
        for (const slot of slideMediaSlotDescriptors(slide)) count(slot.ref);
      }
    }
    for (const ref of Object.keys(course.stage.videoManifest ?? {})) count(ref);
  }
  const totalBytes = [...used.values()].reduce((total, bytes) => total + bytes, 0);
  return { totalBytes, svgBytes };
}

/** File the new course in the folder it was imported into, if that is still there. */
async function fileCourse(tx: Queryable, courseId: string, folderId: string): Promise<void> {
  await tx.query(
    `WITH folder AS (
       SELECT folders.id FROM document_folders folders
         JOIN stage_meta meta ON meta.owner_id = folders.owner_id
        WHERE folders.id = $2 AND meta.stage_id = $1
          FOR SHARE OF folders)
     UPDATE document_stages SET folder_id = folder.id FROM folder WHERE document_stages.id = $1`,
    [courseId, folderId],
  );
}

/** Throws for a course the store would not take. */
function checkCourse({ stage, scenes }: AppDocument): void {
  const checks = [validateAppStage(stage), ...scenes.map((scene) => validateAppScene(scene))];
  const errors = checks.flatMap((check) => (check.valid ? [] : check.errors));
  if (errors.length > 0) {
    const { path, message } = errors[0]!;
    throw new Error(`The course would be invalid: ${path} ${message}`);
  }
}

type Claim = ClaimedRenderJob<'course-import'>;

/** A file of the course: `key` tells it from the others of the import. */
interface CourseFile {
  readonly key: string;
  readonly mimeType: string;
  readonly kind: ImportedAsset['kind'];
  readonly durationSeconds?: number;
  read(): Promise<Uint8Array>;
}

/** Stores the files of the claimed import, each once, also when it starts over. */
async function fileStore({ job, lease }: Claim, signal: AbortSignal) {
  const stored = await resumeStoredAssets(lease, resolveAssetPendingTtlMs());
  return async (file: CourseFile, progress: number): Promise<string> => {
    signal.throwIfAborted();
    const { key, mimeType, kind, durationSeconds } = file;
    const assetId = (stored[key] ??= await storeGeneratedAssetOrThrow({
      ownerId: job.ownerId,
      stageId: job.id,
      bytes: await file.read(),
      mimeType,
      kind,
      durationSeconds,
      afterPut: async (tx, id) => {
        if (!(await recordStoredAsset(tx, lease, key, id))) throw new JobLeaseLostError();
      },
    }));
    const report = { running: true, progress: Math.min(1, progress), stage: null };
    if ((await heartbeatRenderJob(lease, report)) !== 'running') throw new JobLeaseLostError();
    return assetId;
  };
}

/** The course a package holds. */
async function packageCourse(claim: Claim, signal: AbortSignal): Promise<AppDocument> {
  const { job } = claim;
  const read = await partReader(job.id, job.inputParts);
  const archive = await openPackageArchive(read, job.options!.bytes);
  const manifest = await readManifest(archive);
  const projects = await judge(() => readCourseProjects(archive, manifest));
  const { totalBytes, svgBytes } = await judge(() => rehearse(archive, manifest, job.id));

  const storeFile = await fileStore(claim, signal);
  let storedBytes = 0;
  let remaining = MAX_EMBEDDED_MEDIA_BYTES;
  const bound = await installCourseProjects(manifest, projects, (project) => {
    signal.throwIfAborted();
    return installProjectPackage(job.ownerId, project);
  });
  return buildCourse(archive, bound, job.id, async ({ path, ...file }) => {
    storedBytes += archive.files.get(path)!;
    const progress = totalBytes > 0 ? storedBytes / totalBytes : 1;
    // Like the editor and PowerPoint importer, keep SVGs inline. The asset server only
    // offers them as downloads. Encoding the bytes needs no working SVG decoder.
    const bytes = file.kind === 'image' ? svgBytes.get(path) : undefined;
    if (bytes !== undefined && bytes <= remaining) {
      remaining -= bytes;
      signal.throwIfAborted();
      return toDataUri(await archive.read(path), file.mimeType);
    }
    return storeFile({ ...file, key: path, read: () => archive.read(path) }, progress);
  });
}

/** The most slides of a PowerPoint file. */
const MAX_SLIDES = 300;

/** The slides of a PowerPoint file as a course that is named as the file is. */
async function presentationCourse(claim: Claim, signal: AbortSignal): Promise<AppDocument> {
  const { id, options, inputParts } = claim.job;
  const { name, bytes } = options!;
  const read = await partReader(id, inputParts);
  const file = Buffer.alloc(bytes);
  for (let at = 0; at < bytes; at += RENDER_PART_BYTES) {
    file.set(await read(at, Math.min(at + RENDER_PART_BYTES, bytes)), at);
  }
  const storeFile = await fileStore(claim, signal);
  let count = 0;
  const { slides } = await importPptxLocally(file, {
    maxSlides: MAX_SLIDES,
    refuseMore: true,
    signal,
    // The media of a file always come in the same order.
    storeMedia: ({ bytes: media, ...rest }) =>
      storeFile({ ...rest, key: `media/${(count += 1)}`, read: async () => media }, 0.5),
  }).catch((error: unknown) => {
    if (error instanceof UnreadableFileError) {
      throw new ImportFailure('IMPORT_INVALID_PPTX', error.message);
    }
    // It has too many slides, or reading it took too much; one that only ended unexpectedly is tried again.
    if (error instanceof MaterialExtractionError && !error.retryable) {
      throw new ImportFailure('IMPORT_PPTX_TOO_LARGE', error.message);
    }
    throw error;
  });
  if (slides.length === 0) {
    throw new ImportFailure('IMPORT_INVALID_PPTX', 'The PowerPoint file has no slides');
  }
  const now = Date.now();
  const title = name.replace(/\.pptx$/i, '').trim() || titleFromSlide(slides[0]!, 0);
  const course: AppDocument = {
    stage: { id, name: title, createdAt: now, updatedAt: now },
    scenes: slidesToScenes(slides, id).scenes,
    // The slides are the whole course: nothing generates any more.
    outline: { outlines: [], generationComplete: true, createdAt: now, updatedAt: now },
  };
  try {
    checkCourse(course);
  } catch (error) {
    throw new ImportFailure('IMPORT_INVALID_PPTX', (error as Error).message);
  }
  return course;
}

/**
 * Import the file of `claim`: a PowerPoint file by its name, a course package
 * otherwise. Throws an {@link ImportFailure} for one that cannot become a
 * course, and {@link JobLeaseLostError} once the import is not this worker's
 * any more. After any other error it may be tried again.
 */
export async function importCourse(claim: Claim, signal: AbortSignal): Promise<void> {
  const { job, lease } = claim;
  const { name, folderId } = job.options!;
  const courseOf = isPptxMaterial({ originalName: name }) ? presentationCourse : packageCourse;
  try {
    const course = await courseOf(claim, signal);
    signal.throwIfAborted();
    const documents = await getBackgroundDocumentStore(job.ownerId);
    await documents.createDocument(course, {
      inTransaction: async (tx) => {
        if (!(await succeedRenderJob(lease, { queryable: tx }))) throw new JobLeaseLostError();
        if (folderId) await fileCourse(tx, job.id, folderId);
      },
    });
  } catch (error) {
    if (error instanceof AssetStorageFullError || isQuotaRefusal(error)) {
      throw new ImportFailure('ASSET_QUOTA_EXCEEDED', 'The owner’s storage is full');
    }
    throw error;
  }
}

const isQuotaRefusal = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === 'ASSET_QUOTA_EXCEEDED';
