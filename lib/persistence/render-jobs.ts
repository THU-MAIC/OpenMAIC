/**
 * The table behind the durable video export queue (`lib/server/render-queue/`),
 * the course imports (`lib/server/course-import/`) and the course exports
 * (`lib/server/course-export/`). This module only owns the schema and the claim
 * step.
 *
 * `render_jobs` holds one row per job, and `kind` says what it is: a `video`
 * export, a `course-import` or an `export`. Below is what the columns are for a
 * video. An `export` has no archive: it starts `queued` with its `source`, goes
 * to `running`, and its file is kept as a video is.
 * An import has the same archive and lease, and no output: it goes from
 * `queued` to `running`, `attempt` counts the times a worker took it, and the
 * course it creates has the job's id. `stored_assets` maps each file of the
 * package to the asset it was stored as, written in the transaction that
 * stores it: an import that a restart interrupted goes on with the next file,
 * and its files count once against the owner's storage.
 *
 * `owner_id` decides who may read, download and cancel it. The uploaded archive
 * and the rendered MP4 are kept in 8 MiB parts under the job's own namespace of
 * the asset byte store (`AssetByteStore.withPrefix`); `input_parts` and
 * `output_parts` list each part's content hash and size, recorded before the
 * part is written, so cleanup can always find every byte a job stored.
 *
 * The lease columns follow generation runs: a worker holds `lease_worker_id`
 * while it dispatches or follows the job, refreshes `lease_heartbeat_at`, and
 * every write it makes names the `lease_generation` it claimed. `render_target`
 * and `render_job_id` say where the job was sent and under which id, so a
 * worker that takes the lease over asks the render service about the same job.
 * `attempt` counts dispatches; a job lost by the render service is sent again
 * until it reaches the limit.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

/**
 * Version 2: exports of the Runtime contract.
 *
 * `options` is what the client registered. Its parts are the archive alone; a
 * row of an earlier version has none, and its parts are the whole request body
 * the render service gets.
 *
 * `seq` goes up with every change a reader sees, whoever makes it: a trigger
 * counts. A lease or its heartbeat is not such a change.
 */
const RUNTIME_RENDERS = `
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS options JSONB;
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS seq BIGINT NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION openmaic_bump_render_job_seq() RETURNS trigger AS $$
BEGIN
  NEW.seq := OLD.seq + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS openmaic_render_job_seq_trigger ON render_jobs;

CREATE TRIGGER openmaic_render_job_seq_trigger
BEFORE UPDATE ON render_jobs
FOR EACH ROW
WHEN ((OLD.owner_id, OLD.status, OLD.progress)
  IS DISTINCT FROM
      (NEW.owner_id, NEW.status, NEW.progress))
EXECUTE FUNCTION openmaic_bump_render_job_seq();
`;

/** Version 3: course imports, which are uploaded, leased and swept as exports are. */
const COURSE_IMPORTS = `
ALTER TABLE render_jobs
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'video',
  ADD COLUMN IF NOT EXISTS stored_assets JSONB NOT NULL DEFAULT '{}'::jsonb;
`;

/**
 * Version 4: course exports the Runtime makes itself. `source` is the course
 * as it was when the export was asked for, `notices` what its file lacks.
 */
const COURSE_EXPORTS = `
ALTER TABLE render_jobs
  ADD COLUMN IF NOT EXISTS source JSONB,
  ADD COLUMN IF NOT EXISTS notices JSONB;
`;

export const RENDER_JOB_MIGRATIONS: SchemaMigrationSet = {
  store: 'render-jobs',
  migrations: [
    {
      version: 1,
      name: 'baseline',
      transaction: false,
      up: `
CREATE TABLE IF NOT EXISTS render_jobs (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  status              TEXT NOT NULL,
  input_content_type  TEXT NOT NULL,
  input_parts         JSONB NOT NULL DEFAULT '[]'::jsonb,
  output_parts        JSONB NOT NULL DEFAULT '[]'::jsonb,
  output_bytes        BIGINT NOT NULL DEFAULT 0,
  render_target       TEXT,
  render_job_id       TEXT,
  attempt             INTEGER NOT NULL DEFAULT 0,
  lease_worker_id     TEXT,
  lease_heartbeat_at  BIGINT,
  lease_generation    INTEGER NOT NULL DEFAULT 0,
  progress            DOUBLE PRECISION NOT NULL DEFAULT 0,
  stage               TEXT,
  error_code          TEXT,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at         TIMESTAMPTZ,
  CONSTRAINT render_jobs_status_known CHECK (status IN
    ('uploading','queued','dispatched','running','succeeded','failed','cancelled'))
);
CREATE INDEX IF NOT EXISTS render_jobs_status_created_idx
  ON render_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS render_jobs_owner_active_idx
  ON render_jobs (owner_id) WHERE status IN ('uploading','queued','dispatched','running');
`,
    },
    { version: 2, name: 'runtime_renders', up: RUNTIME_RENDERS },
    { version: 3, name: 'course_imports', up: COURSE_IMPORTS },
    { version: 4, name: 'course_exports', up: COURSE_EXPORTS },
  ],
};

/** Create the table, or bring it up to date. Safe on every start. */
export async function ensureRenderJobSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, RENDER_JOB_MIGRATIONS);
}

/** The claim step (`./owner-claims.ts`): a job under way finishes for the account. */
export async function rekeyRenderJobs(
  tx: Queryable,
  fromOwnerId: string,
  toOwnerId: string,
): Promise<number> {
  const moved = await tx.query(
    'UPDATE render_jobs SET owner_id = $2 WHERE owner_id = $1 RETURNING id',
    [fromOwnerId, toOwnerId],
  );
  return moved.rows.length;
}
