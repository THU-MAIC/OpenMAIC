import { DocumentWriteRefusedError } from '@openmaic/storage';
import { applySchemaMigrations } from '@openmaic/storage/pg-migrations';
import type { Queryable } from '@openmaic/storage/document/pg';

/** An installation is a validated, pinned template asset. Asset collection removes this index too. */
export const PBL_PROJECT_MIGRATIONS = {
  store: 'pbl-projects',
  migrations: [
    {
      version: 1,
      name: 'validated-project-assets',
      transaction: true,
      up: `
CREATE TABLE pbl_project_installations (
 asset_id TEXT PRIMARY KEY REFERENCES asset_entries(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, project_version TEXT NOT NULL,
 checksum TEXT NOT NULL, content_hash TEXT NOT NULL
);
CREATE INDEX pbl_project_installations_checksum_idx ON pbl_project_installations(checksum);`,
    },
    {
      version: 2,
      name: 'private-project-drafts',
      transaction: true,
      // A run can save its first draft before the course exists. Only publication
      // attaches a scene and an installed asset. Neither carries the author source.
      up: `
CREATE TABLE pbl_project_drafts (
 owner_id TEXT NOT NULL, stage_id TEXT NOT NULL, target TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK (revision > 0),
 source JSONB NOT NULL CHECK (jsonb_typeof(source) = 'object'),
 verified BOOLEAN NOT NULL DEFAULT FALSE,
 scene_id TEXT, asset_id TEXT REFERENCES pbl_project_installations(asset_id) ON DELETE CASCADE,
 run_id TEXT,
 PRIMARY KEY (owner_id, stage_id, target),
 FOREIGN KEY (stage_id, scene_id) REFERENCES document_scenes(stage_id, id) ON DELETE CASCADE,
 CHECK ((scene_id IS NULL) = (asset_id IS NULL))
);
CREATE INDEX pbl_project_drafts_asset_idx ON pbl_project_drafts(asset_id);
CREATE INDEX pbl_project_drafts_run_idx ON pbl_project_drafts(run_id) WHERE run_id IS NOT NULL;`,
    },
    {
      version: 3,
      name: 'published-project-source',
      transaction: true,
      // Only a successful publication records a snapshot. An existing draft
      // can already contain later edits, so never backfill from that draft.
      // This column follows the owner's installation through claims and GC.
      up: `
ALTER TABLE pbl_project_installations
 ADD COLUMN published_source JSONB CHECK (jsonb_typeof(published_source) = 'object');`,
    },
  ],
};
export const ensurePBLProjectSchema = (db: Queryable) =>
  applySchemaMigrations(db, PBL_PROJECT_MIGRATIONS);

/** Runs on the document write transaction; a failure rolls back publication and its references. */
export async function assertDocumentProjectsInstalled(
  db: Queryable,
  stageId: string,
  ownerId: string,
) {
  const result = await db.query<{ ref: Record<string, unknown> }>(
    `SELECT data->'content'->'projectV3' AS ref FROM document_scenes
     WHERE stage_id=$1 AND data->'content'->'projectV3' IS NOT NULL`,
    [stageId],
  );
  for (const { ref } of result.rows) {
    if (!ref || typeof ref !== 'object') continue; // scene validation owns malformed references
    if (ref.packageId !== undefined)
      throw new DocumentWriteRefusedError(
        stageId,
        'PBL_PROJECT_UNAVAILABLE',
        'PBL package references must be installed before saving the classroom.',
      );
    if (ref.assetId === undefined) continue; // legacy deployment-owned built-ins
    const installed = await db.query(
      `SELECT 1 FROM pbl_project_installations p JOIN asset_entries e ON e.id=p.asset_id
       WHERE p.asset_id=$1 AND p.checksum=$2 AND p.project_id=$3 AND p.project_version=$4
         AND e.principal=$5 AND e.content_hash=p.content_hash AND e.revision=1
         AND EXISTS (SELECT 1 FROM document_asset_refs r WHERE r.stage_id=$6 AND r.asset_id=e.id)`,
      [ref.assetId, ref.checksum, ref.id, ref.version, `owner:${ownerId}`, stageId],
    );
    if (!installed.rows.length)
      throw new DocumentWriteRefusedError(
        stageId,
        'PBL_PROJECT_UNAVAILABLE',
        'PBL project resources are missing, changed or unavailable to this classroom owner.',
      );
  }
}
