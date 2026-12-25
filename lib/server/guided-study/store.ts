import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  isPBLV3Reference,
  type RuntimeRecord,
  type RuntimeSession,
  validateRuntimeRecord,
  validateRuntimeSession,
} from '@openmaic/dsl';
import { DocumentNotFoundError } from '@openmaic/storage';
import { PgRuntimeStore, type Queryable } from '@openmaic/storage/runtime/pg';
import { isEqual } from 'lodash';

import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import {
  applyLearnerState,
  extractLearnerState,
  stripToDesignTemplate,
} from '@/lib/pbl/v2/runtime/learner-state';
import { selectStudyHistory } from '@/lib/pbl/v2/runtime/study-history';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import { GUIDED_KIND, GUIDED_PREFIX, lockProjectHistory } from '@/lib/persistence/guided-study-log';
import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { isStorableText } from '@/lib/persistence/owner-bound-document-store';
import { omitUndefinedObjectMembers } from '@/lib/persistence/plain-json';
import type { PBLContent } from '@/lib/types/stage';

export interface GuidedStudy {
  id: string;
  courseId: string;
  sceneId: string;
  seq: number;
  project: PBLProjectV2;
  work?: unknown;
}

export class GuidedStudyConflict extends Error {}
/** Only before the first handoff can an unresolved history stay on the browser path. */
export class GuidedHistoryConflict extends GuidedStudyConflict {}

// Check before accepting an input or committing a model result. NUL and
// lone surrogates cannot round-trip through a PostgreSQL JSONB record.
export function canStoreStudyText(value: unknown): boolean {
  if (typeof value === 'string') return isStorableText(value);
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(
    ([key, child]) => isStorableText(key) && canStoreStudyText(child),
  );
}

function progress(project: PBLProjectV2) {
  return omitUndefinedObjectMembers({
    state: extractLearnerState(project),
    updatedAt: project.updatedAt,
    proficiency: project.proficiency,
    language: project.language,
    pendingOpenTaskPriorQuizResults: project.pendingOpenTaskPriorQuizResults,
  });
}

type Progress = ReturnType<typeof progress>;
type Origin = { source: 'document' | 'new' | 'runtime'; sessionId?: string; lastSeq?: number };

function projectOf(content: PBLContent) {
  if (content.type !== 'pbl' || isPBLV3Reference(content.projectV3)) return;
  const value = resolvePBLContent(content);
  if (value.kind === 'v2') return value.projectV2;
  if (value.kind === 'legacy') return upgradeLegacyPBLConfigToProjectV2(value.projectConfig);
}

// Only after authorizing course read. The command re-reads under the course lock.
export async function isGuidedScene(db: Queryable, courseId: string, sceneId: string) {
  const { rows } = await db.query<{ content: PBLContent }>(
    "SELECT data->'content' AS content FROM document_scenes WHERE stage_id=$1 AND id=$2",
    [courseId, sceneId],
  );
  return !!rows[0]?.content && !!projectOf(rows[0].content);
}

async function append(db: Queryable, study: GuidedStudy, origin?: Origin, changed = true) {
  // This is the command's transaction. Never retry a failed SQL transaction in place.
  let used = false;
  const store = new PgRuntimeStore(db, {
    withTransaction: (body) => {
      if (used) throw new GuidedStudyConflict();
      used = true;
      return body(db);
    },
  });
  const record = await store.appendRecord(
    {
      id: randomUUID(),
      sessionId: GUIDED_PREFIX + study.id,
      sceneId: study.sceneId,
      createdAt: new Date().toISOString(),
      payload: omitUndefinedObjectMembers({
        version: 1,
        origin,
        design: origin ? stripToDesignTemplate(study.project) : undefined,
        progress: changed ? progress(study.project) : undefined,
        work: study.work,
      }),
    },
    { expectedLastSeq: study.seq ? study.seq - 1 : null },
  );
  return { ...study, seq: record.seq + 1 };
}

/** Read a project card without claiming a legacy log or starting a study.
 * A bound design takes precedence over any later edits to the lesson. */
export async function previewGuidedStudy(
  db: Queryable,
  ownerId: string,
  authorId: string,
  courseId: string,
  sceneId: string,
) {
  const { rows } = await db.query<{ content: PBLContent; id: string | null }>(
    `SELECT d.data->'content' AS content, binding.id FROM document_scenes d
     LEFT JOIN LATERAL (
       SELECT s.id FROM runtime_sessions s JOIN runtime_records r ON r.session_id=s.id AND r.seq=0
        WHERE s.learner_key=$3 AND s.stage_id=d.stage_id AND s.kind=$4 AND r.scene_id=d.id
     ) binding ON true WHERE d.stage_id=$1 AND d.id=$2`,
    [courseId, sceneId, ownerId, GUIDED_KIND],
  );
  const scene = rows[0];
  if (!scene || isPBLV3Reference(scene.content.projectV3)) return;
  if (scene.id) {
    if (rows.length !== 1 || !scene.id.startsWith(GUIDED_PREFIX)) throw new GuidedStudyConflict();
    const study = await getGuidedStudy(db, ownerId, scene.id.slice(GUIDED_PREFIX.length));
    if (!study) throw new GuidedStudyConflict();
    return { id: study.id, project: study.project };
  }
  const project = projectOf(scene.content);
  if (!project) return;
  const history = await readHistory(db, courseId, ownerId, GuidedStudyConflict);
  const selected = selectStudyHistory({
    ...history,
    sceneId,
    project,
    documentLearnerKey: authorId,
  });
  if (selected.source === 'conflict') throw new GuidedStudyConflict(selected.reason);
  return { id: null, project: applyLearnerState(project, selected.learnerState) };
}

async function readHistory(
  db: Queryable,
  stageId: string,
  learnerKey: string,
  Conflict: typeof GuidedStudyConflict,
) {
  const sessions = await db.query<{ id: string; data: RuntimeSession }>(
    "SELECT id,data FROM runtime_sessions WHERE stage_id=$1 AND learner_key=$2 AND kind='pbl'",
    [stageId, learnerKey],
  );
  const records = await db.query<{
    session_id: string;
    seq: string;
    scene_id: string | null;
    data: RuntimeRecord;
  }>(
    'SELECT session_id,seq,scene_id,data FROM runtime_records WHERE session_id=ANY($1::text[]) ORDER BY session_id,seq',
    [sessions.rows.map((s) => s.id)],
  );
  // Do not drop corrupt candidates from a listing and accidentally start over.
  for (const { id, data } of sessions.rows) {
    if (
      !validateRuntimeSession(data).valid ||
      data.id !== id ||
      data.stageId !== stageId ||
      data.learnerKey !== learnerKey ||
      data.kind !== 'pbl'
    )
      throw new Conflict();
  }
  for (const row of records.rows) {
    const record = row.data;
    if (
      !validateRuntimeRecord(record).valid ||
      record.sessionId !== row.session_id ||
      record.seq !== Number(row.seq) ||
      (record.sceneId ?? null) !== row.scene_id
    )
      throw new Conflict();
  }
  return {
    stageId,
    learnerKey,
    sessions: sessions.rows.map((s) => s.data),
    records: records.rows.map((r) => r.data),
  };
}

/** The caller checks course access and accepts the shared command key first.
 * Take over the learner's course as a unit: the old browser shares its log
 * across scenes. A conflict in any of them rolls the handoff back. */
export async function openGuidedStudyIn(
  tx: OwnerTransaction,
  courseId: string,
  sceneId: string,
): Promise<GuidedStudy | undefined> {
  const {
    db,
    actor: { ownerId },
  } = tx;
  await lockProjectHistory(db, ownerId, courseId);
  const meta = await db.query<{ owner_id: string }>(
    'SELECT owner_id FROM stage_meta WHERE stage_id=$1 AND deleted_at IS NULL FOR SHARE',
    [courseId],
  );
  const missing = () => new DocumentNotFoundError(courseId, 'Project unavailable');
  if (!meta.rows[0]) throw missing();

  const sessions = await db.query<{ scene_id: string; id: string; status: string }>(
    `SELECT r.scene_id,s.id,s.status FROM runtime_sessions s
       LEFT JOIN runtime_records r ON r.session_id=s.id AND r.seq=0
      WHERE s.stage_id=$1 AND s.learner_key=$2 AND s.kind=$3`,
    [courseId, ownerId, GUIDED_KIND],
  );
  if (
    sessions.rows.some(
      (s) => !s.scene_id || !s.id.startsWith(GUIDED_PREFIX) || s.status !== 'active',
    )
  )
    throw new GuidedStudyConflict();
  const bindings = new Map(
    sessions.rows.map((s) => [s.scene_id, s.id.slice(GUIDED_PREFIX.length)]),
  );
  if (bindings.size !== sessions.rows.length) throw new GuidedStudyConflict();
  const existing = bindings.get(sceneId);
  if (existing) {
    const study = await getGuidedStudy(db, ownerId, existing, true);
    if (!study) throw missing();
    return study;
  }

  const scenes = await db.query<{ id: string; content: PBLContent }>(
    `SELECT id,data->'content' AS content FROM document_scenes
       WHERE stage_id=$1 AND data->'content'->>'type'='pbl' ORDER BY id`,
    [courseId],
  );
  const requested = scenes.rows.find((s) => s.id === sceneId);
  if (!requested) throw missing();
  if (isPBLV3Reference(requested.content.projectV3)) return undefined;
  // The legacy page can hydrate embedded work. Never send a reader of
  // another author's document back to that path on ambiguous history.
  const Conflict =
    bindings.size || meta.rows[0].owner_id !== ownerId
      ? GuidedStudyConflict
      : GuidedHistoryConflict;
  const history = await readHistory(db, courseId, ownerId, Conflict);
  let opened: GuidedStudy | undefined;
  for (const scene of scenes.rows) {
    if (bindings.has(scene.id)) continue;
    const project = projectOf(scene.content);
    if (!project) continue;
    const selected = selectStudyHistory({
      ...history,
      sceneId: scene.id,
      project,
      documentLearnerKey: meta.rows[0].owner_id,
    });
    if (selected.source === 'conflict') throw new Conflict(selected.reason);

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const store = new PgRuntimeStore(db, { withTransaction: (body) => body(db) });
    await store.createSession({
      id: GUIDED_PREFIX + id,
      stageId: courseId,
      learnerKey: ownerId,
      kind: GUIDED_KIND,
      status: 'active',
      createdAt,
      updatedAt: createdAt,
    });
    const { learnerState, ...origin } = selected;
    const initial = await append(
      db,
      {
        id,
        courseId,
        sceneId: scene.id,
        seq: 0,
        project: applyLearnerState(project, learnerState),
      },
      origin,
    );
    if (scene.id === sceneId) opened = initial;
  }
  if (!opened) throw missing();
  return opened;
}

// Match by private ID and current learner, never by the course's author.
// After a claim, two bindings for the same scene require a decision, even
// on a direct fetch or replay of an existing key.
const visible = `
   FROM runtime_sessions s
   JOIN stage_meta m ON m.stage_id=s.stage_id AND m.deleted_at IS NULL
   JOIN runtime_records first ON first.session_id=s.id AND first.seq=0
   JOIN LATERAL (
     SELECT seq,data FROM runtime_records WHERE session_id=s.id ORDER BY seq DESC LIMIT 1
   ) tail ON true
  WHERE s.id=$1 AND s.learner_key=$2 AND s.kind=$3 AND s.status='active'`;

// A claim can also bring in a browser session for this scene. The session
// recorded at handoff is already accounted for and fenced against new writes.
// Check other sessions by (session_id, scene_id) without replaying their logs.
const ambiguous = `(EXISTS (
    SELECT 1 FROM runtime_sessions other
    JOIN runtime_records r ON r.session_id=other.id AND r.seq=0
    WHERE other.stage_id=s.stage_id AND other.learner_key=s.learner_key
      AND other.kind=s.kind AND other.id<>s.id AND other.status='active'
      AND r.scene_id=first.scene_id
  ) OR EXISTS (
    SELECT 1 FROM runtime_sessions legacy
    WHERE legacy.stage_id=s.stage_id AND legacy.learner_key=s.learner_key
      AND legacy.kind='pbl'
      AND legacy.id IS DISTINCT FROM (first.data#>>'{payload,origin,sessionId}')
      AND EXISTS (SELECT 1 FROM runtime_records r
                   WHERE r.session_id=legacy.id AND r.scene_id=first.scene_id)
  ))`;

export async function getGuidedRevision(db: Queryable, ownerId: string, id: string) {
  const { rows } = await db.query<{ seq: string; conflict: boolean }>(
    `SELECT tail.seq,${ambiguous} AS conflict ${visible}`,
    [GUIDED_PREFIX + id, ownerId, GUIDED_KIND],
  );
  if (rows[0]?.conflict) throw new GuidedStudyConflict();
  return rows[0] ? Number(rows[0].seq) + 1 : undefined;
}

/** Lock only inside an OwnerTransaction. Take a fresh snapshot after waiting
 * for the session lock to see a competing writer's committed tail. */
export async function getGuidedStudy(
  db: Queryable,
  ownerId: string,
  id: string,
  lock = false,
): Promise<GuidedStudy | undefined> {
  const params = [GUIDED_PREFIX + id, ownerId, GUIDED_KIND];
  if (lock) {
    const course = await db.query(
      `SELECT 1 FROM stage_meta m JOIN runtime_sessions s ON m.stage_id=s.stage_id
      WHERE s.id=$1 AND s.learner_key=$2 AND s.kind=$3 AND m.deleted_at IS NULL FOR SHARE OF m`,
      params,
    );
    if (!course.rows.length) return;
    await db.query('SELECT 1 FROM runtime_sessions WHERE id=$1 FOR UPDATE', [params[0]]);
  }
  const { rows } = await db.query<{
    stage_id: string;
    scene_id: string;
    seq: string;
    conflict: boolean;
    design: PBLProjectV2;
    progress: Progress;
    work: unknown;
  }>(
    `SELECT s.stage_id,first.scene_id,tail.seq,${ambiguous} AS conflict,
          first.data#>'{payload,design}' AS design,
          (SELECT data#>'{payload,progress}' FROM runtime_records
            WHERE session_id=s.id AND data->'payload' ? 'progress' ORDER BY seq DESC LIMIT 1) AS progress,
          tail.data#>'{payload,work}' AS work ${visible}`,
    params,
  );
  const row = rows[0];
  if (!row) return;
  if (row.conflict || !row.design || !row.progress) throw new GuidedStudyConflict();
  const { state, ...fields } = row.progress;
  return {
    id,
    courseId: row.stage_id,
    sceneId: row.scene_id,
    seq: Number(row.seq) + 1,
    project: { ...applyLearnerState(row.design, state), ...fields },
    work: row.work ?? undefined,
  };
}

export async function saveGuidedStudyIn(
  tx: OwnerTransaction,
  study: GuidedStudy,
): Promise<GuidedStudy> {
  const current = await getGuidedStudy(tx.db, tx.actor.ownerId, study.id, true);
  if (
    !current ||
    current.courseId !== study.courseId ||
    current.sceneId !== study.sceneId ||
    current.seq !== study.seq ||
    (study.project.runtimeResetEpoch ?? 0) < (current.project.runtimeResetEpoch ?? 0)
  )
    throw new GuidedStudyConflict();
  return append(
    tx.db,
    study,
    undefined,
    !isEqual(progress(current.project), progress(study.project)),
  );
}

export async function listPendingGuidedStudies(db: Queryable, limit: number) {
  const { rows } = await db.query<{ ownerId: string; id: string }>(
    `SELECT s.learner_key AS "ownerId", substr(s.id,length($2)+1) AS id
       FROM runtime_sessions s
       JOIN stage_meta m ON m.stage_id=s.stage_id AND m.deleted_at IS NULL
       JOIN runtime_records first ON first.session_id=s.id AND first.seq=0
       JOIN LATERAL (
         SELECT created_at,data#>'{payload,work}' AS work FROM runtime_records
          WHERE session_id=s.id ORDER BY seq DESC LIMIT 1
       ) tail ON true
      WHERE s.kind=$1 AND starts_with(s.id,$2) AND s.status='active'
        AND tail.work->>'status'='pending' AND NOT ${ambiguous}
        AND COALESCE((tail.work->>'until')::bigint,0) <= $3
      ORDER BY tail.created_at,s.id LIMIT $4`,
    [GUIDED_KIND, GUIDED_PREFIX, Date.now(), limit],
  );
  return rows;
}
