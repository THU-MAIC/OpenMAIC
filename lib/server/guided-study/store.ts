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

import { normalizeProjectRuntime } from '@/lib/pbl/v2/operations/kernel/progress';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import {
  applyLearnerState,
  extractLearnerState,
  stripToDesignTemplate,
} from '@/lib/pbl/v2/runtime/learner-state';
import {
  hasBrowserWork,
  hasEmbeddedWork,
  selectStudyHistory,
} from '@/lib/pbl/v2/runtime/study-history';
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
/** An ambiguous history requires reconciliation, not a retry with a fresh revision. */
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
type Origin = {
  source: 'document' | 'new' | 'runtime';
  sessionId?: string;
  lastSeq?: number;
  skippedEmbedded?: boolean;
};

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
  const { rows } = await db.query<{ content: PBLContent }>(
    "SELECT data->'content' AS content FROM document_scenes WHERE stage_id=$1 AND id=$2",
    [courseId, sceneId],
  );
  const scene = rows[0];
  if (!scene || isPBLV3Reference(scene.content.projectV3)) return;
  const bindings = await guidedBindings(db, courseId, ownerId, sceneId);
  if (bindings.length > 1) throw new GuidedHistoryConflict();
  if (bindings[0]) {
    const study = await getGuidedStudy(db, ownerId, bindings[0].id.slice(GUIDED_PREFIX.length));
    if (!study) throw new GuidedHistoryConflict();
    return { id: study.id, project: study.project };
  }
  const project = projectOf(scene.content);
  if (!project) return;
  const history = await readHistory(db, courseId, ownerId);
  const selected = selectStudyHistory({
    ...history,
    sceneId,
    project,
    documentLearnerKey: authorId,
  });
  if (selected.source === 'conflict') throw new GuidedHistoryConflict(selected.reason);
  const initial = applyLearnerState(project, selected.learnerState);
  normalizeProjectRuntime(initial);
  return { id: null, project: initial };
}

async function readHistory(db: Queryable, stageId: string, learnerKey: string) {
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
      throw new GuidedHistoryConflict();
  }
  for (const row of records.rows) {
    const record = row.data;
    if (
      !validateRuntimeRecord(record).valid ||
      record.sessionId !== row.session_id ||
      record.seq !== Number(row.seq) ||
      (record.sceneId ?? null) !== row.scene_id
    )
      throw new GuidedHistoryConflict();
  }
  return {
    stageId,
    learnerKey,
    sessions: sessions.rows.map((s) => s.data),
    records: records.rows.map((r) => r.data),
  };
}

/** The editor holds the course row. Bind earlier work to the design it
 * was done against before replacing it, even before the first open. */
export async function preserveStudyWorkIn(
  tx: OwnerTransaction,
  courseId: string,
  sceneId: string,
  content: PBLContent,
) {
  const project = projectOf(content);
  if (!project) return;
  if (!hasEmbeddedWork(project)) {
    // Older browsers also saved design-only pages with a separate log.
    // Check just this page under the writer lock. A cover alone should
    // follow edits without starting a study or claiming the course log.
    const {
      db,
      actor: { ownerId },
    } = tx;
    await lockProjectHistory(db, ownerId, courseId);
    const { rows } = await db.query<{ data: RuntimeRecord }>(
      `SELECT r.data FROM runtime_sessions s JOIN runtime_records r ON r.session_id=s.id
       WHERE s.stage_id=$1 AND s.learner_key=$2 AND s.kind='pbl' AND r.scene_id=$3`,
      [courseId, ownerId, sceneId],
    );
    const records = rows.map(({ data }) => data);
    if (!hasBrowserWork(project, records)) return;
  }
  await openGuidedStudyIn(tx, courseId, sceneId);
}

/** The caller checks course access and accepts the shared command key first.
 * Fence the shared browser log in one transaction, adopting every scene
 * with history. Leave unvisited designs unbound until the learner opens them. */
export async function openGuidedStudyIn(
  tx: OwnerTransaction,
  courseId: string,
  sceneId: string,
): Promise<GuidedStudy | undefined> {
  const {
    db,
    actor: { ownerId },
  } = tx;
  const meta = await db.query<{ owner_id: string }>(
    'SELECT owner_id FROM stage_meta WHERE stage_id=$1 AND deleted_at IS NULL FOR SHARE',
    [courseId],
  );
  const missing = () => new DocumentNotFoundError(courseId, 'Project unavailable');
  if (!meta.rows[0]) throw missing();
  // Course edits already hold the ownership row. Take it before the
  // history lock on both paths so an edit and an open cannot deadlock.
  await lockProjectHistory(db, ownerId, courseId);

  const bindings = await guidedBindings(db, courseId, ownerId);
  const existing = bindings.find((s) => s.scene_id === sceneId);
  if (existing) {
    // The read checks for competing histories of this scene after a claim.
    const study = await getGuidedStudy(db, ownerId, existing.id.slice(GUIDED_PREFIX.length), true);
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
  const history = await readHistory(db, courseId, ownerId);
  let opened: GuidedStudy | undefined;
  for (const scene of scenes.rows) {
    if (bindings.some((s) => s.scene_id === scene.id)) continue;
    const project = projectOf(scene.content);
    if (!project) continue;
    const selected = selectStudyHistory({
      ...history,
      sceneId: scene.id,
      project,
      documentLearnerKey: meta.rows[0].owner_id,
    });
    if (selected.source === 'conflict') throw new GuidedHistoryConflict(selected.reason);
    if (scene.id !== sceneId && selected.source === 'new') continue;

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
    // Repair the selected design once, before it becomes immutable for later workers.
    const initialProject = applyLearnerState(project, learnerState);
    normalizeProjectRuntime(initialProject);
    const initial = await append(
      db,
      {
        id,
        courseId,
        sceneId: scene.id,
        seq: 0,
        project: initialProject,
      },
      {
        ...origin,
        // A reader may later sign in as the author. A visit must never hide
        // earlier work that only the author was entitled to see.
        skippedEmbedded:
          (meta.rows[0].owner_id !== ownerId && hasEmbeddedWork(project)) || undefined,
      },
    );
    if (scene.id === sceneId) opened = initial;
  }
  if (!opened) throw missing();
  return opened;
}

// Match by private ID and current learner, never by the course's author.
const visible = `
   FROM runtime_sessions s
   JOIN stage_meta m ON m.stage_id=s.stage_id AND m.deleted_at IS NULL
   JOIN runtime_records first ON first.session_id=s.id AND first.seq=0
   JOIN LATERAL (
     SELECT seq,data FROM runtime_records WHERE session_id=s.id ORDER BY seq DESC LIMIT 1
   ) tail ON true
  WHERE s.id=$1 AND s.learner_key=$2 AND s.kind=$3 AND s.status='active'`;

// A claim can bring along a visit to the cover. Only an initial design
// without a single subsequent action is safe to set aside. A reset counts
// as an action even when its resulting progress looks blank.
const untouched = (record: 'first' | 'r') => `(
  ${record}.data @> '{"payload":{"version":1,"origin":{"source":"new"}}}'
  AND NOT EXISTS (SELECT 1 FROM runtime_records later
                   WHERE later.session_id=${record}.session_id AND later.seq>0))`;

const ambiguous = `(EXISTS (
    SELECT 1 FROM runtime_sessions other
    JOIN runtime_records r ON r.session_id=other.id AND r.seq=0
    WHERE other.stage_id=s.stage_id AND other.learner_key=s.learner_key
      AND other.kind=s.kind AND other.id<>s.id AND other.status='active'
      AND r.scene_id=first.scene_id
      AND (NOT ${untouched('r')} OR (other.id<s.id AND ${untouched('first')}))
  ) OR (
    first.data @> '{"payload":{"origin":{"skippedEmbedded":true}}}'
    AND EXISTS (SELECT 1 FROM stage_meta author
                WHERE author.stage_id=s.stage_id AND author.owner_id=s.learner_key)
  ))`;

// Only fetch records from other browser sessions for this one scene.
// The source log already checked at handoff is fenced against later writes.
const browserCandidates = `(
  SELECT json_build_object('design',first.data#>'{payload,design}', 'records',json_agg(r.data))
    FROM runtime_sessions legacy JOIN runtime_records r ON r.session_id=legacy.id
   WHERE legacy.stage_id=s.stage_id AND legacy.learner_key=s.learner_key AND legacy.kind='pbl'
     AND legacy.id IS DISTINCT FROM (first.data#>>'{payload,origin,sessionId}')
     AND r.scene_id=first.scene_id
  HAVING count(*)>0)`;

type BrowserCandidates = { design: PBLProjectV2; records: RuntimeRecord[] } | null;
function competingBrowserWork(candidates: BrowserCandidates) {
  if (!candidates) return false;
  const { design, records } = candidates;
  return (
    !design ||
    records.some((r) => !validateRuntimeRecord(r).valid) ||
    hasBrowserWork(design, records)
  );
}

// An untouched binding can yield to a claimed history. Recheck the same
// candidates on direct reads and worker recovery, including after sign-in.
async function guidedBindings(db: Queryable, courseId: string, ownerId: string, sceneId?: string) {
  const { rows } = await db.query<{
    scene_id: string;
    id: string;
    status: string;
    untouched: boolean;
    conflict: boolean;
    browser: BrowserCandidates;
  }>(
    `SELECT first.scene_id,s.id,s.status,${untouched('first')} AS untouched,
        ${ambiguous} AS conflict, ${browserCandidates} AS browser FROM runtime_sessions s
       LEFT JOIN runtime_records first ON first.session_id=s.id AND first.seq=0
      WHERE s.stage_id=$1 AND s.learner_key=$2 AND s.kind=$3 AND ($4::text IS NULL OR first.scene_id=$4)`,
    [courseId, ownerId, GUIDED_KIND, sceneId],
  );
  if (rows.some((s) => !s.scene_id || !s.id.startsWith(GUIDED_PREFIX) || s.status !== 'active'))
    throw new GuidedStudyConflict();
  return rows.filter((s) => !s.untouched || (!s.conflict && !competingBrowserWork(s.browser)));
}

export async function getGuidedRevision(db: Queryable, ownerId: string, id: string) {
  const { rows } = await db.query<{ seq: string; conflict: boolean; browser: BrowserCandidates }>(
    `SELECT tail.seq,${ambiguous} AS conflict, ${browserCandidates} AS browser ${visible}`,
    [GUIDED_PREFIX + id, ownerId, GUIDED_KIND],
  );
  if (rows[0] && (rows[0].conflict || competingBrowserWork(rows[0].browser)))
    throw new GuidedHistoryConflict();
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
    browser: BrowserCandidates;
    design: PBLProjectV2;
    progress: Progress;
    work: unknown;
  }>(
    `SELECT s.stage_id,first.scene_id,tail.seq,${ambiguous} AS conflict, ${browserCandidates} AS browser,
          first.data#>'{payload,design}' AS design,
          (SELECT data#>'{payload,progress}' FROM runtime_records
            WHERE session_id=s.id AND data->'payload' ? 'progress' ORDER BY seq DESC LIMIT 1) AS progress,
          tail.data#>'{payload,work}' AS work ${visible}`,
    params,
  );
  const row = rows[0];
  if (!row) return;
  if (row.conflict || competingBrowserWork(row.browser) || !row.design || !row.progress)
    throw new GuidedHistoryConflict();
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
  const pending: { ownerId: string; id: string }[] = [];
  // A claimed browser history can disqualify an otherwise runnable row.
  // Do not let those rows permanently occupy the front of the queue.
  for (let offset = 0; pending.length < limit; offset += limit) {
    const { rows } = await db.query<{ ownerId: string; id: string; browser: BrowserCandidates }>(
      `SELECT s.learner_key AS "ownerId", substr(s.id,length($2)+1) AS id, ${browserCandidates} AS browser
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
      ORDER BY tail.created_at,s.id LIMIT $4 OFFSET $5`,
      [GUIDED_KIND, GUIDED_PREFIX, Date.now(), limit, offset],
    );
    for (const { browser, ...row } of rows) {
      if (!competingBrowserWork(browser)) pending.push(row);
      if (pending.length === limit) break;
    }
    if (rows.length < limit) break;
  }
  return pending;
}
