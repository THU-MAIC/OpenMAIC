/**
 * The sequence numbers of resources whose own tables keep none. Course folders
 * are the first: courses count theirs in `document_stage_revision`, and materials
 * in their own `rev` column.
 *
 * Every write of such a resource raises its number in the same transaction.
 * The row outlives the resource, so a deletion has a number too. A resource
 * without a row has not changed since the table exists; its number is 0.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS resource_revisions (
  owner_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, resource_type, resource_id)
);
`;

export const RESOURCE_REVISION_MIGRATIONS: SchemaMigrationSet = {
  store: 'resource-revisions',
  migrations: [{ version: 1, name: 'baseline', up: SCHEMA, transaction: false }],
};

export async function ensureResourceRevisionSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, RESOURCE_REVISION_MIGRATIONS);
}

/** The type a folder of the material library is counted under; a course folder's is `folder`. */
export const MATERIAL_FOLDER_RESOURCE = 'material-folder';

/** Raise the resource's number by one, or past `above`, and answer it. */
export async function bumpResourceRevision(
  tx: Queryable,
  ownerId: string,
  type: string,
  id: string,
  above = 0,
): Promise<number> {
  const { rows } = await tx.query<{ seq: string }>(
    `INSERT INTO resource_revisions AS r (owner_id, resource_type, resource_id, seq)
     VALUES ($1, $2, $3, $4::bigint + 1)
     ON CONFLICT (owner_id, resource_type, resource_id)
     DO UPDATE SET seq = GREATEST(r.seq, $4::bigint) + 1, updated_at = now()
     RETURNING seq`,
    [ownerId, type, id, above],
  );
  return Number(rows[0]!.seq);
}

/** The numbers of the owner's resources of one type, by id. */
export async function readResourceRevisions(
  db: Queryable,
  ownerId: string,
  type: string,
): Promise<Map<string, number>> {
  const { rows } = await db.query<{ resource_id: string; seq: string }>(
    'SELECT resource_id, seq FROM resource_revisions WHERE owner_id = $1 AND resource_type = $2',
    [ownerId, type],
  );
  return new Map(rows.map((row) => [row.resource_id, Number(row.seq)]));
}
