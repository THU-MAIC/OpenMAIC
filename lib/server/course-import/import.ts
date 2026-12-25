/**
 * Turn a claimed import's package into a course.
 *
 * Everything that can be judged is judged before the first file is stored: the
 * archive's directory, the manifest, the projects, and the course they would
 * make. Then the files are stored one at a time, and the course is created in
 * the transaction that ends the job, so there is one course or none, however
 * often the import is interrupted. Files stored for a course that never came
 * are referred to by nothing, and the asset collector takes them back.
 */
import { nanoid } from 'nanoid';

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import {
  importedDocument,
  storeImportedAudio,
  storeImportedMedia,
  type ImportedAsset,
  type StoreImportedAsset,
} from '@/lib/import/classroom-archive';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { resolveAssetPendingTtlMs } from '@/lib/persistence/asset-pending-ttl';
import { getBackgroundDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { readRenderPart, renderJobBytes } from '@/lib/server/render-queue/bytes';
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
import { RENDER_PART_BYTES } from '@/runtime/contract/schema/renders';

import { MANIFEST_PATH, openPackageArchive, type PackageArchive, type ReadRange } from './archive';
import { ImportFailure, PackageUnavailableError } from './failure';
import { installCourseProjects, readCourseProjects } from './projects';

/** Another worker has the import, or its owner cancelled it: this one stops. */
export class ImportLeaseLostError extends Error {
  constructor() {
    super('The import is no longer this worker’s');
    this.name = 'ImportLeaseLostError';
  }
}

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
    throw new ImportFailure('IMPORT_INVALID_COURSE', `There is no ${MANIFEST_PATH}`);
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

/** Check the course the package would make, and answer how many bytes of files it uses. */
async function rehearse(
  archive: PackageArchive,
  manifest: ClassroomManifest,
  courseId: string,
): Promise<number> {
  const used = new Map<string, number>();
  const { stage, scenes } = await buildCourse(archive, manifest, courseId, async ({ path }) => {
    used.set(path, archive.files.get(path)!);
    return nanoid();
  });
  const checks = [validateAppStage(stage), ...scenes.map((scene) => validateAppScene(scene))];
  const errors = checks.flatMap((check) => (check.valid ? [] : check.errors));
  if (errors.length > 0) {
    const { path, message } = errors[0]!;
    throw new Error(`The course would be invalid: ${path} ${message}`);
  }
  return [...used.values()].reduce((total, bytes) => total + bytes, 0);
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

/**
 * Import the package of `claim`. Throws an {@link ImportFailure} for one that
 * cannot become a course, and {@link ImportLeaseLostError} once the import is
 * not this worker's any more. After any other error it may be tried again.
 */
export async function importCourse(
  { job, lease }: ClaimedRenderJob<'course-import'>,
  signal: AbortSignal,
): Promise<void> {
  const { bytes, folderId } = job.options!;
  const archive = await openPackageArchive(await partReader(job.id, job.inputParts), bytes);
  const manifest = await readManifest(archive);
  const projects = await judge(() => readCourseProjects(archive, manifest));
  const totalBytes = await judge(() => rehearse(archive, manifest, job.id));

  const stored = await resumeStoredAssets(lease, resolveAssetPendingTtlMs());
  let storedBytes = 0;
  const store = async ({ path, mimeType, kind, durationSeconds }: ImportedAsset) => {
    signal.throwIfAborted();
    let assetId = stored[path];
    if (!assetId) {
      assetId = await storeGeneratedAssetOrThrow({
        ownerId: job.ownerId,
        stageId: job.id,
        bytes: await archive.read(path),
        mimeType,
        kind,
        durationSeconds,
        afterPut: async (tx, id) => {
          if (!(await recordStoredAsset(tx, lease, path, id))) throw new ImportLeaseLostError();
        },
      });
      stored[path] = assetId;
    }
    storedBytes += archive.files.get(path)!;
    const progress = totalBytes > 0 ? Math.min(1, storedBytes / totalBytes) : 1;
    if ((await heartbeatRenderJob(lease, { running: true, progress, stage: null })) !== 'running') {
      throw new ImportLeaseLostError();
    }
    return assetId;
  };

  try {
    const bound = await installCourseProjects(manifest, projects, (project) => {
      signal.throwIfAborted();
      return installProjectPackage(job.ownerId, project);
    });
    const course = await buildCourse(archive, bound, job.id, store);
    signal.throwIfAborted();
    const documents = await getBackgroundDocumentStore(job.ownerId);
    await documents.createDocument(course, {
      inTransaction: async (tx) => {
        if (!(await succeedRenderJob(lease, tx))) throw new ImportLeaseLostError();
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
