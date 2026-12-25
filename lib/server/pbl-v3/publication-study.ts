import 'server-only';
import type { PBLV3Reference } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/document/pg';
import { retainDocumentAssets } from '@openmaic/storage/asset/pg';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { notifyDurableAgentEvent } from '@/lib/server/agent-runtime/event-notify-bus';
import { CodingProjectError } from './generation/error';
import type { CompleteProjectSource } from './generation/source';
import { publicationImpact } from './publication-impact';
import { reviseLearningProgress } from './publication-progress';
import type { Study } from './store';

// Only an author's editable page follows publications. Read the actual scene
// binding, never the draft's private edits or a client-supplied version.
export const authorPublication = `SELECT p.checksum, p.published_source AS source,
         page.data #> '{content,projectV3}' AS ref
  FROM pbl_project_drafts d
  JOIN document_scenes page ON page.stage_id=d.stage_id AND page.id=d.scene_id
  JOIN pbl_project_installations p ON p.asset_id=COALESCE($4::text,d.asset_id)
    AND d.asset_id=page.data #>> '{content,projectV3,assetId}'
  WHERE d.owner_id=$1 AND d.stage_id=$2 AND d.target='scene:'||$3 AND d.scene_id=$3
    AND p.published_source IS NOT NULL`;

// Reuse the original learning contract and sandbox for presentation edits.
// Compare immutable published sources, never an in-progress author draft.
export async function sceneBinding(
  db: Queryable,
  ownerId: string,
  stageId: string,
  sceneId: string,
  previousAsset?: string,
  authorId = ownerId,
) {
  const result = await db.query<{
    id: string;
    ref: PBLV3Reference | null;
    original: CompleteProjectSource | null;
    updated: CompleteProjectSource | null;
  }>(
    `SELECT s.id, CASE WHEN prior.asset_id IS NOT NULL THEN pub.ref END AS ref,
              prior.published_source AS original,
              CASE WHEN prior.asset_id IS NOT NULL THEN pub.source END AS updated
       FROM pbl_v3_studies s JOIN stage_meta m ON m.stage_id=s.stage_id
       LEFT JOIN (${authorPublication}) pub ON TRUE
       LEFT JOIN pbl_project_installations prior
         ON prior.asset_id=s.project_reference->>'assetId'
         AND prior.checksum=s.project_reference->>'checksum'
         AND prior.checksum<>pub.checksum
       WHERE s.owner_id=$5 AND s.stage_id=$2 AND s.scene_id=$3 AND NOT s.is_reset
         AND m.owner_id=$1 AND m.deleted_at IS NULL
         AND (s.owner_id<>m.owner_id OR pub.checksum IS NULL OR s.project_reference->>'checksum'=pub.checksum
           OR prior.published_source IS NOT NULL)
       -- An older client may already have opened a blank study for a recolor.
       -- Prefer real work over an untouched automatic open, then an exact pin.
       ORDER BY (pub.checksum IS NOT NULL AND (
           EXISTS (SELECT 1 FROM pbl_v3_roles WHERE study_id=s.id)
           OR EXISTS (SELECT 1 FROM pbl_v3_evidence WHERE study_id=s.id)
           OR (s.state#>>'{position,stageIndex}')::integer > 0
           OR s.state->>'status'='completed')) DESC NULLS LAST,
         (s.project_reference->>'checksum'=pub.checksum) DESC NULLS LAST,
         (s.publication_checksum='') DESC, s.last_used_at DESC`,
    [authorId, stageId, sceneId, previousAsset ?? null, ownerId],
  );
  for (const { id, ref, original, updated } of result.rows) {
    if (!ref) return { id };
    if (original && updated && publicationImpact(original, updated) === 'preview')
      return { id, preview: ref };
    // Publishing can revise the author's own study, but an existing learner
    // must resume their retained assignment instead of starting a new one.
    if (ownerId !== authorId) return { id };
  }
  return null;
}

function busy(): never {
  throw new CodingProjectError(
    'The learning project is busy. Wait for the current teaching turn or test to finish, then retry publishing this verified draft.',
    'PROJECT_SANDBOX_BUSY',
  );
}

/** Called inside the document transaction, after a verified author draft has
 * replaced its own scene. The previous asset comes from the fenced draft CAS.
 * Do not perform remote workspace operations under this lock. */
export async function updatePublishedStudy(
  tx: Queryable,
  owner: string,
  stage: string,
  scene: string,
  previousAsset: string,
) {
  const {
    rows: [change],
  } = await tx.query<{
    before: CompleteProjectSource;
    after: CompleteProjectSource;
    ref: PBLV3Reference;
  }>(
    `SELECT prior.published_source AS before, pub.source AS after, pub.ref
      FROM (${authorPublication}) pub JOIN pbl_project_installations prior ON prior.asset_id=$5
      WHERE prior.checksum<>pub.checksum AND prior.published_source IS NOT NULL`,
    [owner, stage, scene, null, previousAsset],
  );
  const assetId = change?.ref?.assetId;
  if (!change || !assetId) return;
  const impact = publicationImpact(change.before, change.after);
  if (impact === 'preview') return;
  // A prior preview edit might be showing an earlier study. Select the same one
  // that was visible immediately before the document transaction.
  const binding = await sceneBinding(tx, owner, stage, scene, previousAsset);
  if (!binding) return;
  const id = binding.id;
  if (impact === 'incompatible') {
    throw new CodingProjectError(
      'The active workspace cannot safely accept this change. Keep its runtime, file layout and non-preview starter files unchanged, or publish a separate project. The original page and learner files are intact.',
      'PROJECT_UNAVAILABLE',
    );
  }
  const lock = await tx.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',
    ['pbl-v3:' + id],
  );
  if (!lock.rows[0]?.locked) busy();
  const sessions = await tx.query<{ status: string }>(
    `SELECT a.status FROM agent_sessions a JOIN pbl_v3_roles r ON r.session_id=a.id
      WHERE r.study_id=$1 ORDER BY a.id FOR UPDATE OF a NOWAIT`,
    [id],
  );
  if (sessions.rows.some((r) => r.status === 'queued' || r.status === 'running')) busy();
  const {
    rows: [row],
  } = await tx.query<Study>(
    'SELECT * FROM pbl_v3_studies WHERE id=$1 AND owner_id=$2 AND stage_id=$3 AND scene_id=$4 AND NOT is_reset FOR UPDATE',
    [id, owner, stage, scene],
  );
  if (!row?.project_reference?.assetId) busy();
  if (
    row.state.journey !== 'four-stage' ||
    row.state.milestones.length !== 1 ||
    row.state.position.milestoneId !== change.before.lesson.milestones[0]!.id
  )
    return;
  // Do not merge two previously independent histories into one.
  const other = await tx.query(
    `SELECT 1 FROM pbl_v3_studies WHERE owner_id=$1 AND stage_id=$2 AND scene_id=$3
      AND publication_checksum=$4 AND id<>$5 AND NOT is_reset`,
    [owner, stage, scene, change.ref.checksum, id],
  );
  if (other.rows.length)
    throw new CodingProjectError(
      'This version already has a different learning history. Keep the current project or publish a separate page.',
      'PROJECT_UNAVAILABLE',
    );
  if (row.evaluation || row.idle_turn_cleanup?.releasing || row.archive_discard) busy();
  const state = reviseLearningProgress(row.state, impact);
  const ref = change.ref;
  const path = change.before.application.application.frontendPath;
  // The frontend is served at the gateway. Keep the protected file check tied
  // to the bytes originally seeded in this workspace, even across more edits.
  const changedHTML =
    binding.preview ||
    change.before.application.starter[path] !== change.after.application.starter[path];
  const workspace = row.workspace_reference ?? (changedHTML ? row.project_reference : null);
  const report = await tx.query<{ document: unknown; pending: boolean }>(
    `SELECT CASE WHEN status='ready' THEN document END AS document,
            status='generating' AND updated_at>now()-interval '2 minutes' AS pending
     FROM pbl_v3_reports WHERE study_id=$1 AND completion_revision=$2 FOR UPDATE`,
    [id, row.revision],
  );
  if (report.rows[0]?.pending) busy();
  await tx.query(
    `INSERT INTO pbl_v3_publication_history(study_id,revision,project_reference,state,report,impact)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      id,
      row.revision,
      JSON.stringify(row.project_reference),
      JSON.stringify(row.state),
      JSON.stringify(report.rows[0]?.document ?? null),
      impact,
    ],
  );
  const pins = await tx.query<{ asset: string }>(
    `SELECT DISTINCT project_reference->>'assetId' AS asset
    FROM pbl_v3_publication_history WHERE study_id=$1`,
    [id],
  );
  await retainDocumentAssets(tx, {
    stageId: stage,
    referenceId: id,
    assetIds: [...new Set([assetId, ...pins.rows.map((p) => p.asset)])],
    principals: [assetPrincipalForOwner(owner).key],
  });
  await tx.query(
    `UPDATE pbl_v3_studies SET project_reference=$2,project_id=$3,project_version=$4,
    publication_checksum=$5,state=$6,workspace_reference=$7,revision=revision+1
    WHERE id=$1`,
    [
      id,
      JSON.stringify(ref),
      ref.id,
      ref.version,
      ref.checksum,
      JSON.stringify(state),
      workspace ? JSON.stringify(workspace) : null,
    ],
  );
  // Retain transcripts but do not resume invalidated tutor contexts. A late
  // retry must not complete an old command against the new assignment.
  await tx.query("UPDATE pbl_v3_commands SET stage_key='' WHERE study_id=$1 AND result IS NULL", [
    id,
  ]);
  if (state !== row.state) {
    await tx.query(
      `UPDATE pbl_v3_roles SET stage_key='',context_key='history:'||session_id
      WHERE study_id=$1 AND context_key NOT LIKE 'history:%' AND ($2 OR role='mentor')`,
      [id, impact === 'decision'],
    );
  }
  await notifyDurableAgentEvent(tx, { kind: 'session', sessionId: id });
}
