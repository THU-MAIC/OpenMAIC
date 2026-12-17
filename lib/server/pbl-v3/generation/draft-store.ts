import 'server-only';
import type { Queryable } from '@openmaic/storage/document/pg';
import { PROJECT_LIMITS } from '@/lib/pbl/v3/package-policy';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  canonicalizeOwner,
  canonicalizeStoredOwner,
  forwardOwnerWrite,
} from '@/lib/persistence/owner-merges';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { readStoredSource, type ProjectSource } from './source';

export type DraftScope = {
  ownerId: string;
  stageId: string;
  order: number;
  sceneId?: string;
  assetId?: string;
  runId?: string;
  fence?: (tx: Queryable) => Promise<void>;
};
export type DraftRecord = { revision: number; source: ProjectSource; verified: boolean };

export class DraftConflict extends Error {
  constructor(readonly reason: 'changed' | 'missing-source' = 'changed') {
    super('The project or its source changed or is unavailable. Read the page again.');
  }
}

// A page number identifies only a vacant slot. After publication the draft
// follows that scene across reorders, even if another page uses the same asset.
function target(scope: DraftScope) {
  if (scope.sceneId) return 'scene:' + scope.sceneId;
  return scope.runId ? `run:${scope.runId}:${scope.order}` : 'page:' + scope.order;
}

async function checkPage(tx: Queryable, scope: DraftScope, sceneId?: string, assetId?: string) {
  const { rows } = await tx.query<{ id: string; asset_id: string | null }>(
    `SELECT id, data #>> '{content,projectV3,assetId}' AS asset_id
       FROM document_scenes WHERE stage_id=$1 AND scene_order=$2`,
    [scope.stageId, scope.order],
  );
  if (
    sceneId
      ? rows.length !== 1 || rows[0]!.id !== sceneId || rows[0]!.asset_id !== assetId
      : rows.length !== 0
  )
    throw new DraftConflict();
}

async function access<T>(
  scope: DraftScope,
  work: (tx: Queryable, key: [string, string, string]) => Promise<T>,
): Promise<T> {
  if (!!scope.sceneId !== !!scope.assetId || (scope.runId && (!scope.fence || scope.sceneId))) {
    throw new DraftConflict();
  }
  const store = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return store.withTransaction(async (tx) => {
    // Both generators run in the background and can outlive an owner claim.
    // Match each document writer's lock order: the workbench takes its
    // session lease before the stage, a generation run takes its lease after.
    const owner = await forwardOwnerWrite(tx, scope.ownerId);
    if (!scope.runId) await scope.fence?.(tx);
    const { rows } = await tx.query<{ owner_id: string; deleted_at: unknown }>(
      'SELECT owner_id, deleted_at FROM stage_meta WHERE stage_id=$1 FOR UPDATE',
      [scope.stageId],
    );
    const stage = rows[0];
    if (stage ? stage.owner_id !== owner || stage.deleted_at !== null : !scope.runId) {
      throw new DraftConflict();
    }
    if (scope.runId) {
      await scope.fence!(tx);
    } else {
      // Prevent workbench changes and verification during an active or paused run.
      const { assertCourseWritableIn } = await import('@/lib/server/generation/run/store');
      await assertCourseWritableIn(tx, scope.stageId);
    }
    await checkPage(tx, scope, scope.sceneId, scope.assetId);
    return work(tx, [owner, scope.stageId, target(scope)]);
  });
}

// An authorized workbench can discover its pending page without reading
// private source or taking a write lock. Actual draft operations still fence.
export async function hasPendingDraft(scope: Pick<DraftScope, 'ownerId' | 'stageId' | 'order'>) {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const owner = await canonicalizeStoredOwner(scope.ownerId);
  const { rows } = await pool.query(
    'SELECT 1 FROM pbl_project_drafts WHERE owner_id=$1 AND stage_id=$2 AND target=$3 AND scene_id IS NULL',
    [owner, scope.stageId, target(scope)],
  );
  return rows.length > 0;
}

export function readDraft(scope: DraftScope): Promise<DraftRecord> {
  return access(scope, async (tx, key) => {
    const { rows } = await tx.query<DraftRecord>(
      `SELECT revision, source, verified FROM pbl_project_drafts
        WHERE owner_id=$1 AND stage_id=$2 AND target=$3 AND asset_id IS NOT DISTINCT FROM $4`,
      [...key, scope.assetId ?? null],
    );
    if (rows[0]) {
      const stored = rows[0];
      return {
        ...stored,
        source: readStoredSource(stored.source),
        verified: stored.verified,
      };
    }
    if (!scope.sceneId) return { revision: 0, source: {}, verified: false };

    // A duplicate or a reimport can share the owner's immutable installation.
    // Fork the published source on first edit access, never a newer draft.
    // A pasted ID or a foreign archive cannot supply the source or authorize it.
    const copy = await tx.query<DraftRecord>(
      `INSERT INTO pbl_project_drafts(owner_id,stage_id,target,revision,source,scene_id,asset_id)
       SELECT $1, $2, $3, 1, p.published_source, s.id, p.asset_id
       FROM document_scenes s
       JOIN document_asset_refs r ON r.stage_id=s.stage_id AND r.scene_id=s.id AND r.scope='scene'
       JOIN pbl_project_installations p ON p.asset_id=r.asset_id
       JOIN asset_entries e ON e.id=p.asset_id
       WHERE s.stage_id=$2 AND s.id=$4 AND p.asset_id=$5 AND p.published_source IS NOT NULL
         AND e.principal=$6 AND e.content_hash=p.content_hash AND e.revision=1
         AND s.data #>> '{content,projectV3,checksum}'=p.checksum
         AND s.data #>> '{content,projectV3,id}'=p.project_id
         AND s.data #>> '{content,projectV3,version}'=p.project_version
       ON CONFLICT DO NOTHING RETURNING revision, source, verified`,
      [...key, scope.sceneId, scope.assetId, assetPrincipalForOwner(key[0]).key],
    );
    if (!copy.rows[0]) throw new DraftConflict('missing-source');
    return { ...copy.rows[0], source: readStoredSource(copy.rows[0].source) };
  });
}

export async function saveDraft(
  scope: DraftScope,
  expectedRevision: number,
  source: ProjectSource,
): Promise<DraftRecord> {
  const json = JSON.stringify(source);
  if (Buffer.byteLength(json) > PROJECT_LIMITS.bytes)
    throw new Error('Project source is too large.');
  return access(scope, async (tx, key) => {
    const result =
      expectedRevision === 0 && !scope.sceneId
        ? await tx.query<DraftRecord>(
            `INSERT INTO pbl_project_drafts(owner_id,stage_id,target,source,run_id,revision)
           VALUES ($1,$2,$3,$4::jsonb,$5,1) ON CONFLICT DO NOTHING RETURNING revision, source, verified`,
            [...key, json, scope.runId ?? null],
          )
        : await tx.query<DraftRecord>(
            `UPDATE pbl_project_drafts SET source=$4::jsonb, revision=revision+1, verified=false
           WHERE owner_id=$1 AND stage_id=$2 AND target=$3 AND revision=$5
             AND asset_id IS NOT DISTINCT FROM $6 RETURNING revision, source, verified`,
            [...key, json, expectedRevision, scope.assetId ?? null],
          );
    if (!result.rows[0]) throw new DraftConflict();
    return result.rows[0];
  });
}

export function markVerified(scope: DraftScope, revision: number, verified = true): Promise<void> {
  return access(scope, async (tx, key) => {
    const result = await tx.query(
      `UPDATE pbl_project_drafts SET verified=$6
       WHERE owner_id=$1 AND stage_id=$2 AND target=$3 AND revision=$4
         AND asset_id IS NOT DISTINCT FROM $5 RETURNING revision`,
      [...key, revision, scope.assetId ?? null, verified],
    );
    if (!result.rows.length) throw new DraftConflict();
  });
}

/** Called inside the fenced document write, after the scene has been stored. */
export async function bindDraft(
  tx: Queryable,
  scope: DraftScope,
  revision: number,
  sceneId: string,
  assetId: string,
): Promise<void> {
  const owner = await canonicalizeOwner(tx, scope.ownerId);
  if (scope.sceneId && scope.sceneId !== sceneId) throw new DraftConflict();
  const owned = await tx.query(
    'SELECT 1 FROM stage_meta WHERE stage_id=$1 AND owner_id=$2 AND deleted_at IS NULL',
    [scope.stageId, owner],
  );
  if (!owned.rows.length) throw new DraftConflict();
  await checkPage(tx, scope, sceneId, assetId);
  // The compiler identifies the full author source, including private parts.
  // Reusing the installation must never overwrite a different published source.
  const result = await tx.query(
    `WITH bound AS (
       UPDATE pbl_project_drafts SET target=$6, scene_id=$7, asset_id=$8, run_id=NULL
       WHERE owner_id=$1 AND stage_id=$2 AND target=$3 AND revision=$4 AND verified
         AND asset_id IS NOT DISTINCT FROM $5 RETURNING asset_id, source
     )
     UPDATE pbl_project_installations p SET published_source=b.source
       FROM bound b
      WHERE p.asset_id=b.asset_id AND (p.published_source IS NULL OR p.published_source=b.source)
      RETURNING p.asset_id`,
    [
      owner,
      scope.stageId,
      target(scope),
      revision,
      scope.assetId ?? null,
      'scene:' + sceneId,
      sceneId,
      assetId,
    ],
  );
  if (!result.rows.length) throw new DraftConflict();
}
