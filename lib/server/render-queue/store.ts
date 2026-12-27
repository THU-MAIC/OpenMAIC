/**
 * The job rows of the video exports, course imports and course exports: admission, upload, the
 * owner's reads and cancel (`./commands.ts`), and the lease-fenced
 * writes of the runner that dispatches and follows each job. Schema:
 * `lib/persistence/render-jobs.ts`.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';

import { ensureRenderJobSchema } from '@/lib/persistence/render-jobs';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { ExportNotices, StartExportBody } from '@/runtime/contract/schema/exports';
import type { RegisterImportBody } from '@/runtime/contract/schema/imports';

/** What the client registered, by the kind of job. */
export interface JobOptions {
  video: JobOptions['export'];
  'course-import': RegisterImportBody;
  /** `name` is the file name, fixed when the export was asked for. */
  export: StartExportBody & { courseId: string; name: string };
}
export type JobKind = keyof JobOptions;

// What the render service makes is an export too, with a limit of its own: a
// video takes minutes, and does not hold back the other files.
function kinds(kind: JobKind) {
  return kind === 'course-import' ? [kind] : ['export', 'video'];
}

export type RenderJobStatus =
  | 'uploading'
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

const UNFINISHED: readonly RenderJobStatus[] = ['uploading', 'queued', 'dispatched', 'running'];
/**
 * Jobs that hold a slot: unfinished ones, and cancelled ones the render
 * service has not confirmed cancelling yet (it may still be rendering them).
 * `$1` is {@link UNFINISHED}.
 */
// A leased worker may still be waiting for the id of an accepted dispatch.
const CANCEL_PENDING =
  "(status = 'cancelled' AND (render_job_id IS NOT NULL OR lease_worker_id IS NOT NULL))";
const HOLDS_SLOT = `(status = ANY($1::text[]) OR ${CANCEL_PENDING})`;
const AT_RENDER: readonly RenderJobStatus[] = ['dispatched', 'running'];

/** One stored part of an archive or MP4: its content hash and size. */
export interface RenderJobPart {
  hash: string;
  bytes: number;
}

export interface RenderJob<K extends JobKind = 'video'> {
  id: string;
  seq: number;
  ownerId: string;
  status: RenderJobStatus;
  /** What the client registered; null for a job of an earlier version (see the schema). */
  options: JobOptions[K] | null;
  kind: K extends 'course-import' ? K : 'export' | 'video';
  inputParts: RenderJobPart[];
  outputParts: RenderJobPart[];
  outputBytes: number;
  renderTarget: string | null;
  renderJobId: string | null;
  attempt: number;
  progress: number;
  stage: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** What the file of an `export` lacks, once it succeeded. */
  notices: ExportNotices | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

export interface RenderJobLease {
  jobId: string;
  workerId: string;
  generation: number;
}

export interface ClaimedRenderJob<K extends JobKind = 'video'> {
  job: RenderJob<K>;
  lease: RenderJobLease;
}

interface RenderJobRow extends Record<string, unknown> {
  id: string;
  seq: string | number;
  options: unknown;
  owner_id: string;
  status: RenderJobStatus;
  kind: JobKind;
  input_parts: RenderJobPart[];
  output_parts: RenderJobPart[];
  output_bytes: string | number;
  render_target: string | null;
  render_job_id: string | null;
  attempt: number;
  lease_generation: number;
  progress: number;
  stage: string | null;
  error_code: string | null;
  error_message: string | null;
  notices: ExportNotices | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

const COLUMNS = `id, seq, owner_id, status, options, kind, input_parts,
  output_parts, output_bytes, render_target, render_job_id, attempt,
  lease_generation, progress, stage, error_code, error_message, notices,
  created_at, updated_at, finished_at`;

function renderJob<K extends JobKind = 'video'>(row: RenderJobRow): RenderJob<K> {
  return {
    id: row.id,
    seq: Number(row.seq),
    ownerId: row.owner_id,
    status: row.status,
    options: row.options as JobOptions[K] | null,
    kind: row.kind as RenderJob<K>['kind'],
    inputParts: row.input_parts,
    outputParts: row.output_parts,
    outputBytes: Number(row.output_bytes),
    renderTarget: row.render_target,
    renderJobId: row.render_job_id,
    attempt: row.attempt,
    progress: row.progress,
    stage: row.stage,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    notices: row.notices,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

const SCHEMA_STATE_KEY = Symbol.for('openmaic.render-jobs.schema');
const schemaState = globalThis as typeof globalThis & {
  [SCHEMA_STATE_KEY]?: { connectionString: string; ready: Promise<void> };
};

/** The persistence provider, with `render_jobs` provisioned on first use. */
export async function renderQueuePersistence() {
  const connectionString = process.env.DATABASE_URL ?? '';
  const persistence = await getServerPersistenceProvider(connectionString);
  const cached = schemaState[SCHEMA_STATE_KEY];
  if (!cached || cached.connectionString !== connectionString) {
    const ready = withSchemaBootstrapLock(
      persistence.pool as unknown as ConnectableQueryable,
      ensureRenderJobSchema,
    );
    schemaState[SCHEMA_STATE_KEY] = { connectionString, ready };
    ready.catch(() => {
      if (schemaState[SCHEMA_STATE_KEY]?.ready === ready) delete schemaState[SCHEMA_STATE_KEY];
    });
  }
  await schemaState[SCHEMA_STATE_KEY]!.ready;
  return persistence;
}

/** Forget the provisioned schema (tests that drop it). */
export function resetRenderJobSchemaForTests(): void {
  delete schemaState[SCHEMA_STATE_KEY];
}

export type RenderAdmissionRefusal = 'QUEUE_FULL' | 'OWNER_LIMIT';

interface RenderLimits {
  kind: JobKind;
  ownerId: string;
  maxJobs: number;
  maxJobsPerOwner: number;
}

async function heldSlots(db: Queryable, { kind, ownerId }: RenderLimits) {
  const { rows } = await db.query<{ total: string; owned: string; uploading: boolean }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE owner_id = $2 AND status = ANY($1::text[]))::text AS owned,
            bool_or(owner_id = $2 AND status = 'uploading') AS uploading
       FROM render_jobs WHERE kind = $3 AND ${HOLDS_SLOT}`,
    [UNFINISHED, ownerId, kind],
  );
  const { total, owned, uploading } = rows[0]!;
  return { total: Number(total), owned: Number(owned), uploading };
}

function atOwnerLimit(owned: number, { maxJobsPerOwner }: RenderLimits) {
  return maxJobsPerOwner > 0 && owned >= maxJobsPerOwner;
}

function limitReached(
  { total, owned }: { total: number; owned: number },
  limits: RenderLimits,
): RenderAdmissionRefusal | undefined {
  if (atOwnerLimit(owned, limits)) return 'OWNER_LIMIT';
  if (total >= limits.maxJobs) return 'QUEUE_FULL';
}

/** Predict the locked check without cancelling the upload a new job would replace. */
export async function checkRenderLimits(db: Queryable, limits: RenderLimits) {
  const held = await heldSlots(db, limits);
  if (held.uploading && atOwnerLimit(held.owned, limits)) {
    held.owned--;
    held.total--;
  }
  return limitReached(held, limits);
}

/**
 * Admit a job, or refuse it: in `uploading`, or in `queued` when it comes with
 * its `source` instead of an archive. It is refused when the deployment already
 * holds `maxJobs` unfinished jobs of its kind, or the owner `maxJobsPerOwner`.
 * Admissions are serialized on one advisory lock, so two at once cannot both
 * take the last slot.
 *
 * A job its owner cancelled counts for the deployment until the render service
 * confirms, but no longer for the owner, who may export again at once.
 *
 * An owner at its limit whose upload is not complete gets that one's slot: a
 * page that was reloaded cannot go on with its archive.
 */
export async function createRenderJob<K extends JobKind>(
  tx: Queryable,
  input: RenderLimits & { id: string; kind: K; options: JobOptions[K]; source?: unknown },
): Promise<{ id: string } | { refused: RenderAdmissionRefusal }> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('render-jobs.admission', 0))");
  let held = await heldSlots(tx, input);
  if (atOwnerLimit(held.owned, input)) {
    await tx.query(
      `UPDATE render_jobs SET status = 'cancelled', finished_at = now(), updated_at = now()
        WHERE id = (SELECT id FROM render_jobs
                     WHERE owner_id = $1 AND kind = $2 AND status = 'uploading'
                     ORDER BY created_at LIMIT 1)`,
      [input.ownerId, input.kind],
    );
    held = await heldSlots(tx, input);
  }
  const refused = limitReached(held, input);
  if (refused) return { refused };
  const { id } = input;
  await tx.query(
    `INSERT INTO render_jobs (id, kind, owner_id, status, input_content_type, options, source)
     VALUES ($1, $2, $3, $4, 'application/zip', $5::jsonb, $6::jsonb)`,
    [
      id,
      input.kind,
      input.ownerId,
      input.source === undefined ? 'uploading' : 'queued',
      JSON.stringify(input.options),
      input.source === undefined ? null : JSON.stringify(input.source),
    ],
  );
  return { id };
}

/** Add the next input part, in the transaction that locked the uploading job. */
export async function appendRenderInputPart(
  tx: Queryable,
  jobId: string,
  part: RenderJobPart,
): Promise<void> {
  await tx.query(
    `UPDATE render_jobs SET input_parts = input_parts || $2::jsonb, updated_at = now()
      WHERE id = $1`,
    [jobId, JSON.stringify([part])],
  );
}

/** The upload is complete: the locked job joins the queue. */
export async function queueRenderJob(tx: Queryable, jobId: string): Promise<void> {
  await tx.query(
    `UPDATE render_jobs SET status = 'queued', updated_at = now()
      WHERE id = $1 AND status = 'uploading'`,
    [jobId],
  );
}

/**
 * Cancel a job. An unfinished one becomes `cancelled`; the runner holding a
 * job already sent to the render service cancels it there. Any other job has
 * nothing to cancel elsewhere: its worker just loses the lease, and with it
 * the right to write. A finished one is left as it is.
 */
export async function cancelRenderJob(tx: Queryable, jobId: string) {
  const result = await tx.query(
    `UPDATE render_jobs
        SET status = 'cancelled', finished_at = now(), updated_at = now(),
            lease_worker_id = CASE WHEN kind = 'video' THEN lease_worker_id END
      WHERE id = $1 AND status = ANY($2::text[]) RETURNING id`,
    [jobId, UNFINISHED],
  );
  return result.rows.length > 0;
}

// Older workers can still upload videos during a rolling upgrade. Only fill
// in display fields for readers: the runner needs the original upload format.
// Before course IDs were recorded the download was named after the job.
function ownerJob<K extends JobKind>(row: RenderJobRow): RenderJob<K> {
  if (row.kind === 'video') {
    const options = row.options as Partial<JobOptions['video']> | null;
    if (!options?.format) {
      row.options = { courseId: row.id, name: `${row.id}.mp4`, ...options, format: 'video' };
    }
  }
  return renderJob<K>(row);
}

/** The owner's job, if there is one; with `lock`, for the rest of the transaction. */
export async function readRenderJob<K extends JobKind>(
  db: Queryable,
  kind: K,
  jobId: string,
  ownerId: string,
  lock = false,
): Promise<RenderJob<K> | null> {
  const result = await db.query<RenderJobRow>(
    `SELECT ${COLUMNS} FROM render_jobs
      WHERE id = $1 AND owner_id = $2 AND kind = ANY($3::text[]) AND (kind = 'video' OR options IS NOT NULL)
      ${lock ? 'FOR UPDATE' : ''}`,
    [jobId, ownerId, kinds(kind)],
  );
  const row = result.rows[0];
  return row ? ownerJob<K>(row) : null;
}

/** The owner's jobs until they expire, newest first. */
export async function listRenderJobs<K extends JobKind>(
  db: Queryable,
  kind: K,
  ownerId: string,
): Promise<RenderJob<K>[]> {
  const result = await db.query<RenderJobRow>(
    `SELECT ${COLUMNS} FROM render_jobs
      WHERE owner_id = $1 AND kind = ANY($2::text[]) AND (kind = 'video' OR options IS NOT NULL)
      ORDER BY created_at DESC, id`,
    [ownerId, kinds(kind)],
  );
  return result.rows.map(ownerJob<K>);
}

/** Queued video exports ahead of this one, oldest first (0 when it is next). */
export async function renderJobQueuePosition(
  job: Pick<RenderJob, 'id' | 'createdAt'>,
): Promise<number> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query<{ ahead: string }>(
    `SELECT count(*)::text AS ahead FROM render_jobs
      WHERE kind = 'video' AND status = 'queued' AND (created_at, id) < ($1::timestamptz, $2::text)`,
    [job.createdAt, job.id],
  );
  return Number(result.rows[0]!.ahead);
}

/** Whether a queued export waits for dispatch. */
export async function hasQueuedRenderJob(): Promise<boolean> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query(
    "SELECT 1 FROM render_jobs WHERE kind = 'video' AND status = 'queued' LIMIT 1",
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Claim the oldest export this worker should act on: a queued one (only when
 * `dispatch` says the render service has room), a job at the render service
 * nobody follows (its worker's lease went stale, or was given up), or a job
 * cancelled after it was sent that nobody has cancelled at the render service
 * yet. Each claim bumps the lease
 * generation, which fences every write of the previous holder.
 */
export async function claimRenderJob(
  workerId: string,
  options: { leaseTtlMs: number; dispatch: boolean },
): Promise<ClaimedRenderJob | null> {
  const { withTransaction } = await renderQueuePersistence();
  const staleBefore = Date.now() - options.leaseTtlMs;
  const stale = '(lease_worker_id IS NULL OR lease_heartbeat_at < $1)';
  const claimable = `kind = 'video' AND (
      (status = ANY($2::text[]) AND ${stale})
      OR (${CANCEL_PENDING} AND ${stale})
      OR ($3::boolean AND status = 'queued' AND ${stale}))`;
  return withTransaction(async (tx) => {
    const locked = await tx.query<{ id: string }>(
      `SELECT id FROM render_jobs WHERE ${claimable}
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [staleBefore, AT_RENDER, options.dispatch],
    );
    const id = locked.rows[0]?.id;
    if (!id) return null;
    const updated = await tx.query<RenderJobRow>(
      `UPDATE render_jobs
          SET lease_worker_id = $2, lease_heartbeat_at = $3,
              lease_generation = lease_generation + 1, updated_at = now()
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, workerId, Date.now()],
    );
    const row = updated.rows[0]!;
    return {
      job: renderJob(row),
      lease: { jobId: row.id, workerId, generation: row.lease_generation },
    };
  });
}

/** Whether the lease of `$1` to `$3` ({@link leaseParams}) is still held. */
export const HELD = 'id = $1 AND lease_worker_id = $2 AND lease_generation = $3';
export const leaseParams = (lease: RenderJobLease) => [
  lease.jobId,
  lease.workerId,
  lease.generation,
];

/**
 * Refresh the lease, with the progress the render service reported. Answers
 * the job's status (a `cancelled` one is to be cancelled at the render
 * service), or null once the lease is no longer held.
 */
export async function heartbeatRenderJob(
  lease: RenderJobLease,
  report?: { running: boolean; progress: number; stage: string | null },
): Promise<RenderJobStatus | null> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query<{ status: RenderJobStatus }>(
    `UPDATE render_jobs
        SET lease_heartbeat_at = $4,
            status = CASE WHEN $5::boolean AND status = 'dispatched' THEN 'running' ELSE status END,
            progress = CASE WHEN status = ANY($6::text[]) THEN COALESCE($7, progress) ELSE progress END,
            stage = CASE WHEN status = ANY($6::text[]) AND $5::boolean IS NOT NULL THEN $8 ELSE stage END
      WHERE ${HELD} RETURNING status`,
    [
      ...leaseParams(lease),
      Date.now(),
      report ? report.running : null,
      AT_RENDER,
      report ? report.progress : null,
      report?.stage ?? null,
    ],
  );
  return result.rows[0]?.status ?? null;
}

/**
 * Count a dispatch before the archive is sent: a worker that dies after the
 * render service accepted the job but before it recorded the id leaves the
 * job queued, and the next dispatch counts as another attempt. Answers the
 * attempt this dispatch is, or null once the lease or job is gone.
 */
export async function beginRenderJobDispatch(
  lease: RenderJobLease,
  maxAttempts: number,
): Promise<number | 'limit' | null> {
  const { pool } = await renderQueuePersistence();
  // The limit is checked before counting: a job already sent `maxAttempts`
  // times answers 'limit' and is not counted again.
  const result = await pool.query<{ attempt: number }>(
    `UPDATE render_jobs SET attempt = attempt + 1, updated_at = now()
      WHERE ${HELD} AND status = 'queued' AND attempt < $4 RETURNING attempt`,
    [...leaseParams(lease), maxAttempts],
  );
  if (result.rows[0]) return result.rows[0].attempt;
  const held = await pool.query(
    `SELECT 1 FROM render_jobs WHERE ${HELD} AND status = 'queued'`,
    leaseParams(lease),
  );
  return (held.rowCount ?? 0) > 0 ? 'limit' : null;
}

/**
 * The render service certainly did not take the job (it refused it, or never
 * received the whole archive): the dispatch does not count.
 */
export async function undoRenderJobDispatch(lease: RenderJobLease): Promise<void> {
  const { pool } = await renderQueuePersistence();
  await pool.query(
    `UPDATE render_jobs
        SET attempt = greatest(attempt - 1, 0), lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE ${HELD} AND status = 'queued'`,
    leaseParams(lease),
  );
}

/** The render service accepted the queued job under `renderJobId`. */
export async function markRenderJobDispatched(
  lease: RenderJobLease,
  target: string,
  renderJobId: string,
): Promise<boolean> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query(
    `UPDATE render_jobs
        SET status = 'dispatched', render_target = $4, render_job_id = $5,
            progress = 0, stage = NULL, updated_at = now()
      WHERE ${HELD} AND status = 'queued'`,
    [...leaseParams(lease), target, renderJobId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Give the job up without changing what it waits for (the render service had
 * no room, or this process is stopping): the next claim picks it up.
 */
export async function releaseRenderJob(lease: RenderJobLease): Promise<void> {
  const { pool } = await renderQueuePersistence();
  await pool.query(
    `UPDATE render_jobs SET lease_worker_id = NULL, lease_heartbeat_at = NULL WHERE ${HELD}`,
    leaseParams(lease),
  );
}

/** Give a job of `./worker.ts` up for another worker, or this one after a restart: the attempt does not count. */
export async function parkJob(lease: RenderJobLease): Promise<void> {
  const { pool } = await renderQueuePersistence();
  await pool.query(
    `UPDATE render_jobs
        SET attempt = greatest(attempt - 1, 0), lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE ${HELD}`,
    leaseParams(lease),
  );
}

/** The render service lost the job: back to the queue, to be sent again from the start. */
export async function requeueRenderJob(lease: RenderJobLease): Promise<boolean> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query(
    `UPDATE render_jobs
        SET status = 'queued', render_target = NULL, render_job_id = NULL, progress = 0,
            stage = NULL, lease_worker_id = NULL, lease_heartbeat_at = NULL, updated_at = now()
      WHERE ${HELD} AND status = ANY($4::text[])`,
    [...leaseParams(lease), AT_RENDER],
  );
  return (result.rowCount ?? 0) > 0;
}

/** The job failed; it stays readable (with why) until the sweep removes it. */
export async function failRenderJob(
  lease: RenderJobLease,
  errorCode: string,
  errorMessage: string,
): Promise<boolean> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query(
    `UPDATE render_jobs
        SET status = 'failed', error_code = $4, error_message = $5, finished_at = now(),
            lease_worker_id = NULL, lease_heartbeat_at = NULL, updated_at = now()
      WHERE ${HELD} AND status = ANY($6::text[])`,
    [...leaseParams(lease), errorCode, errorMessage, ['queued', ...AT_RENDER]],
  );
  return (result.rowCount ?? 0) > 0;
}

/** The output parts recorded so far, or null once the lease or job is gone. */
export async function readRenderJobOutputParts(
  lease: RenderJobLease,
  queryable?: Queryable,
): Promise<RenderJobPart[] | null> {
  const db = queryable ?? (await renderQueuePersistence()).pool;
  const result = await db.query<{ output_parts: RenderJobPart[] }>(
    `SELECT output_parts FROM render_jobs WHERE ${HELD} AND status = ANY($4::text[]) FOR UPDATE`,
    [...leaseParams(lease), AT_RENDER],
  );
  return result.rows[0]?.output_parts ?? null;
}

/**
 * Forget the output parts an earlier copy left (it was interrupted, or the
 * job was sent again); the caller has deleted their bytes. False once the
 * lease or job is gone.
 */
export async function resetRenderJobOutput(
  lease: RenderJobLease,
  queryable?: Queryable,
): Promise<boolean> {
  const db = queryable ?? (await renderQueuePersistence()).pool;
  const result = await db.query(
    `UPDATE render_jobs SET output_parts = '[]'::jsonb, output_bytes = 0, updated_at = now()
      WHERE ${HELD} AND status = ANY($4::text[]) RETURNING id`,
    [...leaseParams(lease), AT_RENDER],
  );
  return result.rows.length > 0;
}

/**
 * The job was cancelled while its archive was on its way, and the render
 * service took it under `renderJobId`: recorded, so the cancel there is
 * retried like any other. False once the lease is gone.
 */
export async function recordCancelledRenderJob(
  lease: RenderJobLease,
  target: string,
  renderJobId: string,
): Promise<boolean> {
  const { pool } = await renderQueuePersistence();
  const result = await pool.query(
    `UPDATE render_jobs SET render_target = $4, render_job_id = $5
      WHERE ${HELD} AND status = 'cancelled' RETURNING id`,
    [...leaseParams(lease), target, renderJobId],
  );
  return result.rows.length > 0;
}

/**
 * The render service confirmed the cancel: nothing is left to do. Until then
 * the job keeps its `render_job_id`, so a worker claims it again once this
 * lease goes stale and retries the cancel.
 */
export async function finishRenderJobCancel(lease: RenderJobLease): Promise<void> {
  const { pool } = await renderQueuePersistence();
  await pool.query(
    `UPDATE render_jobs
        SET render_job_id = NULL, lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE ${HELD} AND status = 'cancelled'`,
    leaseParams(lease),
  );
}

/**
 * Record an output part, before or with its bytes (`queryable`: the
 * transaction that writes them); false once the lease or job is gone.
 */
export async function recordRenderOutputPart(
  lease: RenderJobLease,
  part: RenderJobPart,
  totalBytes: number,
  queryable?: Queryable,
): Promise<boolean> {
  const db = queryable ?? (await renderQueuePersistence()).pool;
  const result = await db.query(
    `UPDATE render_jobs
        SET output_parts = output_parts || $4::jsonb, output_bytes = $5,
            lease_heartbeat_at = $6, updated_at = now()
      WHERE ${HELD} AND status = ANY($7::text[]) RETURNING id`,
    [...leaseParams(lease), JSON.stringify([part]), totalBytes, Date.now(), AT_RENDER],
  );
  return result.rows.length > 0;
}

/**
 * Claim the oldest job of `kind`, one of `./worker.ts`, that is queued or that no worker follows any more
 * (its lease is `leaseTtlMs` old, or was given up), and count the attempt.
 */
export async function claimJob<K extends Exclude<JobKind, 'video'>>(
  kind: K,
  workerId: string,
  leaseTtlMs: number,
): Promise<ClaimedRenderJob<K> | null> {
  const { pool } = await renderQueuePersistence();
  const now = Date.now();
  const result = await pool.query<RenderJobRow>(
    `UPDATE render_jobs
        SET status = 'running', attempt = attempt + 1, lease_worker_id = $1,
            lease_heartbeat_at = $2, lease_generation = lease_generation + 1, updated_at = now()
      WHERE id = (SELECT id FROM render_jobs
                   WHERE kind = $4 AND status IN ('queued', 'running')
                     AND (lease_worker_id IS NULL OR lease_heartbeat_at < $3)
                   ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}`,
    [workerId, now, now - leaseTtlMs, kind],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    job: renderJob<K>(row),
    lease: { jobId: row.id, workerId, generation: row.lease_generation },
  };
}

/** What the job was given to work on, or null once the lease or job is gone. */
export async function readJobSource<T>(lease: RenderJobLease): Promise<T | null> {
  const { pool } = await renderQueuePersistence();
  const { rows } = await pool.query<{ source: T }>(
    `SELECT source FROM render_jobs WHERE ${HELD}`,
    leaseParams(lease),
  );
  return rows[0]?.source ?? null;
}

/** What an import has stored of its package: the asset of each file, by its path in it. */
export type StoredAssets = Record<string, string>;

/**
 * The files of the package an earlier, interrupted attempt stored, for this
 * one to use. Nothing refers to their assets yet, so each is kept for as long
 * again; one that is gone is not named.
 */
export async function resumeStoredAssets(
  lease: RenderJobLease,
  pendingTtlMs: number,
): Promise<StoredAssets> {
  const { pool } = await renderQueuePersistence();
  const { rows } = await pool.query<{ path: string; asset_id: string }>(
    `WITH stored AS (
       SELECT path, asset_id FROM render_jobs, jsonb_each_text(stored_assets) AS s(path, asset_id)
        WHERE ${HELD}),
     kept AS (
       UPDATE asset_entries SET expires_at = now() + make_interval(secs => $4::double precision / 1000)
        WHERE id IN (SELECT asset_id FROM stored) AND committed_at IS NULL
       RETURNING id)
     SELECT stored.path, stored.asset_id FROM stored JOIN kept ON kept.id = stored.asset_id`,
    [...leaseParams(lease), pendingTtlMs],
  );
  return Object.fromEntries(rows.map((row) => [row.path, row.asset_id]));
}

/** Record a stored file in the transaction that stores it; false once the lease or job is gone. */
export async function recordStoredAsset(
  tx: Queryable,
  lease: RenderJobLease,
  path: string,
  assetId: string,
): Promise<boolean> {
  const result = await tx.query(
    `UPDATE render_jobs SET stored_assets = stored_assets || $4::jsonb
      WHERE ${HELD} AND status = 'running' RETURNING id`,
    [...leaseParams(lease), JSON.stringify({ [path]: assetId })],
  );
  return result.rows.length > 0;
}

/**
 * The job is done: every output part of an export is stored; the course of an
 * import is written in the same transaction (`queryable`). `name` renames the
 * file of an export.
 */
export async function succeedRenderJob(
  lease: RenderJobLease,
  {
    queryable,
    notices,
    name,
  }: { queryable?: Queryable; notices?: ExportNotices; name?: string } = {},
): Promise<boolean> {
  const db = queryable ?? (await renderQueuePersistence()).pool;
  const result = await db.query(
    `UPDATE render_jobs
        SET status = 'succeeded', progress = 1, finished_at = now(), notices = $5::jsonb,
            options = options || jsonb_strip_nulls(jsonb_build_object('name', $6::text)),
            lease_worker_id = NULL, lease_heartbeat_at = NULL, updated_at = now()
      WHERE ${HELD} AND status = ANY($4::text[]) RETURNING id`,
    [...leaseParams(lease), AT_RENDER, notices ? JSON.stringify(notices) : null, name ?? null],
  );
  return result.rows.length > 0;
}

/** A job's stored parts the sweep has taken over: nothing records or reads them any more. */
export interface TakenRenderParts {
  id: string;
  input: RenderJobPart[];
  output: RenderJobPart[];
}

/**
 * End the uploads that stopped writing `staleUploadMs` ago: they fail, so an
 * upload that resumes can record no more parts, and their parts are taken
 * with the other finished jobs' inputs.
 */
export async function abandonStaleRenderUploads(
  tx: Queryable,
  staleUploadMs: number,
): Promise<void> {
  await tx.query(
    `UPDATE render_jobs
        SET status = 'failed', error_code = 'UPLOAD_ABANDONED',
            error_message = 'The upload did not complete', finished_at = now(), updated_at = now()
      WHERE status = 'uploading'
        AND updated_at < now() - make_interval(secs => $1::double precision / 1000)`,
    [staleUploadMs],
  );
}

/**
 * Take the input parts of finished jobs: the row forgets them in the same
 * statement that returns them, so only the caller deletes their bytes. In
 * PostgreSQL a part is recorded and written in one transaction, so there is no
 * written-but-unlisted part for it to miss.
 */
export async function takeFinishedRenderInputs(
  tx: Queryable,
  limit = 50,
): Promise<TakenRenderParts[]> {
  const result = await tx.query<{ id: string; input_parts: RenderJobPart[] }>(
    `WITH taken AS (
       SELECT id, input_parts FROM render_jobs
        WHERE finished_at IS NOT NULL AND input_parts <> '[]'::jsonb
        ORDER BY finished_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE render_jobs r SET input_parts = '[]'::jsonb FROM taken
      WHERE r.id = taken.id
     RETURNING taken.id, taken.input_parts`,
    [limit],
  );
  return result.rows.map((row) => ({ id: row.id, input: row.input_parts, output: [] }));
}

/**
 * Take the jobs finished `retentionMs` ago: their rows are deleted in the
 * statement that returns their parts. A cancelled job whose cancel the render
 * service has not confirmed stays (it may still be rendering, and keeps its
 * slot and its retries) until `finishRenderJobCancel` clears it.
 */
export async function takeExpiredRenderJobs(
  tx: Queryable,
  retentionMs: number,
  limit = 50,
): Promise<TakenRenderParts[]> {
  const result = await tx.query<{
    id: string;
    input_parts: RenderJobPart[];
    output_parts: RenderJobPart[];
  }>(
    `WITH taken AS (
       SELECT id FROM render_jobs
        WHERE finished_at < now() - make_interval(secs => $1::double precision / 1000)
          AND NOT ${CANCEL_PENDING}
        ORDER BY finished_at LIMIT $2 FOR UPDATE SKIP LOCKED)
     DELETE FROM render_jobs r USING taken WHERE r.id = taken.id
     RETURNING r.id, r.input_parts, r.output_parts`,
    [retentionMs, limit],
  );
  return result.rows.map((row) => ({
    id: row.id,
    input: row.input_parts,
    output: row.output_parts,
  }));
}

export type { Queryable };
