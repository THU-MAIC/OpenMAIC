import 'server-only';
import { createLogger } from '@/lib/logger';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import { applyStudyCommand, studyTransaction, type StudyAdmission } from './commands';
import { authorizeStudy, authorizeStudyWorker } from './study-access';
import {
  projectReportMilestones,
  projectReportOutcomes,
  projectReportSummary,
} from '@/lib/pbl/v3/report-summary';
import { responseLanguage } from './communication';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { SandboxError, sandboxConflict } from '@/lib/sandbox/errors';
import { withServiceCaller } from '@/lib/server/service-calls/scope';
import { analyzeLearningReport } from './report-analysis';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { OrchestrationEvent } from '@/lib/pbl/v3/domain/orchestration/events';
import type { LearningReport } from '@/lib/pbl/v3/report';
import { reportTextExcerpt } from '@/lib/pbl/v3/report';
import { handoffEchoes } from '@/lib/pbl/v3/conversation';
import { LearningStore, type Study, type RoleBinding } from './store';
import { projectFor } from './runtime';
import { reviewQuestions } from './review-question';
import { canViewProjectReport } from './stage-progress';
import { decisionResponseLabel } from '@/lib/pbl/v3/domain/orchestration/decisions';
import { abortable } from '@/lib/server/agent-runtime/abortable';

// Evidence sampling is part of the cached report projection.
const REPORT_FORMAT_VERSION = 6;
const HISTORY_LIMIT = 1000;
const RECORD_BYTES = 32768;
const TEXT_LIMIT = 240000;
const DETAIL_LIMIT = 12000;
const DECISION_FIELD_LIMIT = 4000;
const currentRole = "r.context_key <> ('history:' || r.session_id)";

/** Bounded presentation of durable evidence; the underlying append-only history is retained. */
async function buildLearningEvidence(db: PoolClient, row: Study): Promise<LearningReport> {
  const id = row.id;
  const project = projectFor(row);
  let truncated = false;
  let remaining = TEXT_LIMIT / 3;
  const boundedText = (text: string) => {
    const clipped = reportTextExcerpt(text, Math.min(DETAIL_LIMIT, remaining));
    remaining -= clipped.length;
    if (clipped.length < text.length) truncated = true;
    return clipped;
  };
  const evidence: LearningReport['evidence'] = [];
  // A new decision invalidates all preceding answers. New tests keep the same
  // decision, plan and code, but supersede the old verdict and reflection.
  // Keep timestamp precision in PostgreSQL for evidence without an event sequence.
  const {
    rows: [cutoff],
  } = await db.query<{
    decision: number;
    assessment: number;
    decisionAt: string;
    assessmentAt: string;
  }>(
    `SELECT
       COALESCE(max((state->>'lastSequence')::int) FILTER (WHERE impact='decision'),-1) AS decision,
       COALESCE(max((state->>'lastSequence')::int),-1) AS assessment,
       COALESCE(max(created_at) FILTER (WHERE impact='decision'),'-infinity')::text AS "decisionAt",
       COALESCE(max(created_at),'-infinity')::text AS "assessmentAt"
     FROM pbl_v3_publication_history WHERE study_id=$1`,
    [id],
  );
  const eventParams = [id, row.state.lastSequence, cutoff!.decision, cutoff!.assessment];
  const currentEvents = `FROM pbl_v3_events WHERE study_id=$1 AND sequence<=$2 AND sequence>$3
    AND (sequence>$4 OR NOT (
      event->>'type' IN ('evaluation.recorded','remediation.entered','quiz.recorded','recap.completed',
        'milestone.completed','session.completed')
      OR (event->>'type'='artifact.review.completed' AND event->>'artifactKind'='code')
      OR (event->>'type'='stage.completed' AND event->>'stageIndex' IN ('2','3'))
    ))`;
  const records = await db.query<{
    sequence: number;
    at: number;
    event: OrchestrationEvent | null;
    clipped: boolean;
  }>(
    `SELECT sequence,(extract(epoch FROM recorded_at)*1000)::float8 AS at,
       CASE WHEN event->>'type'='decision.recorded' THEN jsonb_build_object(
         'type','decision.recorded','milestoneId',event->>'milestoneId',
         'decisionId',event->>'decisionId',
         'chosen',left(event->>'chosen',$7),
         'rationale',left(event->>'rationale',$7))
       WHEN octet_length(event::text)<=$6 THEN event END AS event,
       (event->>'type'='decision.recorded' AND
         (length(event->>'chosen')>$7 OR length(event->>'rationale')>$7)) AS clipped
     ${currentEvents} ORDER BY sequence DESC LIMIT $5`,
    [...eventParams, HISTORY_LIMIT + 1, RECORD_BYTES, DECISION_FIELD_LIMIT],
  );
  if (records.rows.length > HISTORY_LIMIT) truncated = true;
  const versions = new Map<string, string>();
  for (const { event } of records.rows.slice(0, HISTORY_LIMIT).toReversed()) {
    const hash =
      event?.type === 'artifact.recorded'
        ? event.artifact.workspaceRevisionId
        : event?.type === 'evaluation.recorded'
          ? event.evaluation.revision.id
          : undefined;
    if (hash && !versions.has(hash)) versions.set(hash, `v${versions.size + 1}`);
  }
  const versionLabel = (hash: string) => versions.get(hash);
  // Allocate presentation space to formal learner decisions before generated artifacts.
  const prioritized = records.rows
    .slice(0, HISTORY_LIMIT)
    .sort(
      (a, b) =>
        Number(b.event?.type === 'decision.recorded') -
        Number(a.event?.type === 'decision.recorded'),
    );
  const decisionCount = prioritized.filter((row) => row.event?.type === 'decision.recorded').length;
  // Reserve equal space across revisions, including display text, literal learner
  // fields and separately retained question/label context for model projection.
  const decisionAllowance = Math.min(
    DECISION_FIELD_LIMIT,
    Math.max(0, Math.floor((TEXT_LIMIT / 3 / Math.max(1, decisionCount) - 40) / 7)),
  );
  for (const { sequence, at, event, clipped } of prioritized) {
    if (!event) {
      truncated = true;
      continue;
    }
    let detail: string | undefined, version: string | undefined;
    let learnerText: LearningReport['evidence'][number]['learnerText'];
    let decisionContext: LearningReport['evidence'][number]['decisionContext'];
    let recordClipped = clipped;
    let milestoneId = 'milestoneId' in event ? event.milestoneId : undefined;
    switch (event.type) {
      case 'decision.recorded': {
        const d = project.definition.decisions.find((d) => d.id === event.decisionId);
        // Reserve separate space for the answer and reason so neither hides the other.
        const allowance = decisionAllowance;
        const answer = reportTextExcerpt(event.chosen ?? '', allowance);
        const rationale =
          event.rationale === undefined || event.rationale === null
            ? undefined
            : reportTextExcerpt(event.rationale, allowance);
        learnerText = { answer, ...(rationale ? { rationale } : {}) };
        const label = decisionResponseLabel(d, event.chosen ?? '');
        decisionContext = {
          ...(d && { responseType: d.responseType ?? 'choice' }),
          question: reportTextExcerpt(d?.decisionPrompt ?? event.decisionId, allowance),
          answerLabel: reportTextExcerpt(label, allowance),
        };
        detail = `${decisionContext.question}: ${decisionContext.answerLabel}`;
        if (rationale) detail += `\nRationale: ${rationale}`;
        recordClipped ||=
          answer.length < (event.chosen?.length ?? 0) ||
          (rationale?.length ?? 0) < (event.rationale?.length ?? 0) ||
          (d?.decisionPrompt ?? event.decisionId).length > allowance ||
          label.length > allowance;
        break;
      }
      case 'artifact.recorded':
        milestoneId = event.artifact.milestoneId;
        detail =
          event.artifact.kind === 'plan'
            ? (event.content ?? '')
            : (event.changedPaths?.join('\n') ?? event.artifact.value);
        version = event.artifact.workspaceRevisionId
          ? versionLabel(event.artifact.workspaceRevisionId)
          : undefined;
        break;
      case 'evaluation.recorded':
        milestoneId = event.evaluation.milestoneId;
        detail = `${event.evaluation.status}\n${event.evaluation.publicFeedback ?? ''}`;
        version = versionLabel(event.evaluation.revision.id);
        break;
      case 'quiz.recorded':
        detail = `${event.quiz.score}/${event.quiz.total} · attempt ${event.quiz.attempt}`;
        break;
      case 'milestone.completed':
        detail =
          project.definition.milestones.find((m) => m.id === event.milestoneId)?.title ??
          event.milestoneId;
        break;
      case 'recap.completed':
      case 'teaching.completed':
      case 'artifact.review.completed':
        detail = event.type;
        break;
    }
    if (detail !== undefined) {
      remaining -= (learnerText?.answer.length ?? 0) + (learnerText?.rationale?.length ?? 0);
      remaining -=
        (decisionContext?.question.length ?? 0) + (decisionContext?.answerLabel.length ?? 0);
      const text = boundedText(detail);
      if (!text && detail) continue;
      evidence.push({
        sequence,
        at,
        milestoneId,
        kind: event.type,
        detail: text,
        ...(learnerText ? { learnerText } : {}),
        ...(decisionContext ? { decisionContext } : {}),
        ...(recordClipped ||
        text.length < detail.length ||
        (detail.length >= 12000 &&
          event.type === 'artifact.recorded' &&
          event.content?.endsWith('…（后略）'))
          ? { truncated: true }
          : {}),
        ...(version ? { version } : {}),
      });
    }
  }
  evidence.reverse();
  const counts = Object.fromEntries(
    (
      await db.query<{ kind: string; count: number }>(
        `SELECT event->>'type' AS kind,count(*)::int AS count ${currentEvents} GROUP BY event->>'type'`,
        eventParams,
      )
    ).rows.map((r) => [r.kind, r.count]),
  );
  const conversations: LearningReport['conversations'] = [];
  remaining = TEXT_LIMIT / 3;
  const bindings = await db.query<
    RoleBinding & {
      available: boolean;
      last: number;
    }
  >(
    `SELECT r.session_id,r.role,r.context_key,r.stage_key,
       a.id IS NOT NULL AND a.deleted_at IS NULL AS available,
       COALESCE((SELECT max(seq) FROM agent_session_events WHERE session_id=r.session_id),0) AS last
     FROM pbl_v3_roles r LEFT JOIN agent_sessions a ON a.id=r.session_id
     WHERE r.study_id=$1 AND ${currentRole} ORDER BY a.updated_at DESC NULLS LAST,r.session_id LIMIT $2`,
    [id, HISTORY_LIMIT + 1],
  );
  if (bindings.rows.length > HISTORY_LIMIT) truncated = true;
  let eventsRemaining = HISTORY_LIMIT;
  const visibleBindings = bindings.rows.slice(0, HISTORY_LIMIT);
  for (const [bindingIndex, binding] of visibleBindings.entries()) {
    if (!binding.available) {
      truncated = true;
      continue;
    }
    const allowance = Math.max(
      1,
      Math.floor(eventsRemaining / (visibleBindings.length - bindingIndex)),
    );
    const entries = await db.query<{ id: number; at: number; type: string; data: unknown }>(
      `WITH candidates AS NOT MATERIALIZED (
         SELECT e.*,COALESCE(i.seq,CASE WHEN e.type='user_message' THEN e.seq END) AS input_id
         FROM agent_session_events e LEFT JOIN LATERAL (
           SELECT u.seq,COALESCE((SELECT min(n.seq) FROM agent_session_events n
             WHERE n.session_id=$1 AND n.type='user_message' AND n.seq>u.seq AND n.seq<=$2),$2::bigint+1) AS until
           FROM agent_session_events u WHERE e.type<>'user_message'
             AND u.session_id=$1 AND u.type='user_message' AND u.seq<=e.seq
           ORDER BY u.seq DESC LIMIT 1
         ) i ON true
         WHERE e.session_id=$1 AND e.seq<=$2 AND (
           (e.type='user_message' AND COALESCE(e.data->>'pblOpening','false')<>'true'
             AND e.data->>'pblRepairEvaluationId' IS NULL) OR
           (e.type='message_end' AND e.data->'message'->>'role'='assistant'
             AND jsonb_path_exists(e.data,'$.message.content[*] ? (@.type == "text" && @.text != "")')) OR
           (e.type='pbl_learner_handoff' AND jsonb_typeof(e.data->'question')='string'
             AND length(e.data->>'question')>0) OR
           (e.type='tool_execution_end' AND e.data->>'toolName' IN
             ('request_skill_review','request_learner_help','respond_to_learner')
             AND COALESCE(e.data->>'isError','false')<>'true'
             AND NOT EXISTS (SELECT 1 FROM agent_session_events h
               WHERE h.session_id=e.session_id AND h.type='pbl_learner_handoff'
                 AND h.seq<=$2 AND h.data->>'toolCallId'=e.data->>'toolCallId'))
         ) AND (e.type='user_message' OR NOT EXISTS (
           SELECT 1 FROM agent_session_events h WHERE h.session_id=e.session_id
             AND h.type='pbl_learner_handoff' AND h.seq>=i.seq AND h.seq<i.until
             AND h.data->>'canonical'='true' AND jsonb_typeof(h.data->'question')='string'
             AND length(btrim(h.data->>'question'))>0
             AND (e.type<>'pbl_learner_handoff' OR e.seq<h.seq)
         ))
       ), sampled AS (
         (SELECT * FROM candidates ORDER BY seq ASC LIMIT (($3::int+1)/2))
         UNION
         (SELECT * FROM candidates ORDER BY seq DESC LIMIT ($3::int/2))
       )
       SELECT e.seq AS id,e.ts::float8 AS at,e.type,
         (CASE WHEN e.type='user_message' THEN jsonb_build_object(
           'text',left(e.data->>'text',$5),'pblOpening',e.data->'pblOpening',
           'pblTextClipped',length(e.data->>'text')>$5)
         WHEN e.type='pbl_learner_handoff' THEN jsonb_build_object(
           'question',left(e.data->>'question',$5),'canonical',e.data->'canonical',
           'toolCallId',e.data->'toolCallId','spokenAt',e.data->'spokenAt','pblTextClipped',length(e.data->>'question')>$5)
         WHEN octet_length(e.data::text)<=$4 THEN e.data END) ||
         jsonb_build_object('pblInputId',e.input_id) AS data
       FROM sampled e ORDER BY e.seq DESC`,
      [binding.session_id, binding.last, allowance + 1, RECORD_BYTES, DETAIL_LIMIT],
    );
    let conversationTruncated = entries.rows.length > allowance;
    // The extra row detects truncation; discard the middle sentinel, not the
    // oldest learner turn. With one slot, retain the opening rather than the tail.
    const selected = conversationTruncated
      ? [
          ...entries.rows.slice(0, Math.floor(allowance / 2)),
          ...entries.rows.slice(-Math.ceil(allowance / 2)),
        ]
      : entries.rows;
    eventsRemaining -= selected.length;
    const messages: Array<
      LearningReport['conversations'][number]['messages'][number] & {
        scope: string;
        inputId?: number;
        messageId?: number;
        spokenAt?: number;
        handoff: boolean;
        canonical?: boolean;
      }
    > = [];
    const pushMessage = (
      sequence: number,
      at: number,
      role: 'user' | 'assistant',
      text: string,
      source: {
        inputId?: number;
        messageId?: number;
        spokenAt?: number;
        handoff?: boolean;
        canonical?: boolean;
      } = {},
    ) => {
      if (text)
        messages.push({
          sequence,
          at,
          role,
          text,
          scope: binding.session_id,
          handoff: source.handoff === true,
          canonical: source.canonical,
          inputId: source.inputId,
          messageId: source.messageId,
          spokenAt: source.spokenAt,
        });
    };
    const questions = reviewQuestions(selected);
    for (const entry of selected) {
      if (!entry.data) {
        conversationTruncated = true;
        continue;
      }
      const data = entry.data as {
        text?: string;
        pblOpening?: boolean;
        pblInputId?: number;
        pblTextClipped?: boolean;
        message?: {
          role?: string;
          timestamp?: number;
          content?: { type: string; text?: string }[];
        };
      };
      if (data.pblTextClipped) conversationTruncated = true;
      const inputId =
        typeof data.pblInputId === 'number' && Number.isSafeInteger(data.pblInputId)
          ? data.pblInputId
          : undefined;
      const receipt = questions.get(entry.id);
      if (receipt)
        pushMessage(entry.id, entry.at, 'assistant', receipt.text, {
          inputId,
          handoff: true,
          canonical: receipt.canonical,
          spokenAt: receipt.spokenAt,
        });
      if (entry.type === 'user_message') {
        // Only real learner messages belong in the visible transcript.
        if (!data.pblOpening && typeof data.text === 'string')
          pushMessage(entry.id, entry.at, 'user', data.text);
      }
      if (
        entry.type === 'message_end' &&
        data.message?.role === 'assistant' &&
        Array.isArray(data.message.content)
      ) {
        const text = data.message.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text ?? '')
          .join('\n');
        if (text)
          pushMessage(entry.id, entry.at, 'assistant', text, {
            inputId,
            messageId: entry.id,
            spokenAt: data.message.timestamp,
          });
      }
    }
    const duplicates = handoffEchoes(messages);
    const retained = messages.filter((message) => !duplicates.has(message));
    const perMessage = Math.min(
      DETAIL_LIMIT,
      Math.floor(
        remaining / (visibleBindings.length - bindingIndex) / Math.max(1, retained.length),
      ),
    );
    conversations.push({
      role: binding.role,
      milestone: binding.context_key,
      messages: retained
        .flatMap((message) => {
          const text = boundedText(reportTextExcerpt(message.text, perMessage));
          if (text.length < message.text.length) conversationTruncated = true;
          return text
            ? [{ sequence: message.sequence, at: message.at, role: message.role, text }]
            : [];
        })
        .sort((a, b) => a.sequence - b.sequence),
      truncated: conversationTruncated,
    });
  }
  remaining = TEXT_LIMIT / 3;
  const saved = await db.query<{
    id: string;
    at: number;
    milestone_id: string;
    kind: string;
    actor: string;
    detail: Record<string, unknown> | null;
  }>(
    `SELECT id,(extract(epoch FROM created_at)*1000)::float8 AS at,milestone_id,kind,actor,
       CASE WHEN octet_length(detail::text)<=$3 THEN detail END AS detail
     FROM pbl_v3_evidence WHERE study_id=$1 AND kind<>'response-language' AND created_at>$4
       AND (created_at>$5 OR detail->>'artifactKind' IS DISTINCT FROM 'final')
     ORDER BY id DESC LIMIT $2`,
    [id, HISTORY_LIMIT + 1, RECORD_BYTES, cutoff!.decisionAt, cutoff!.assessmentAt],
  );
  if (saved.rows.length > HISTORY_LIMIT) truncated = true;
  const savedEvidence: LearningReport['evidence'] = [];
  for (const item of saved.rows.slice(0, HISTORY_LIMIT)) {
    if (!item.detail) {
      truncated = true;
      continue;
    }
    const detail = JSON.stringify(
      {
        actor: item.actor,
        ...Object.fromEntries(
          Object.entries(item.detail).filter(
            ([key]) =>
              !['fingerprint', 'previousHash', 'expectedHash', 'requestId', 'changes'].includes(
                key,
              ),
          ),
        ),
      },
      null,
      2,
    );
    const text = boundedText(detail);
    if (!text && detail) continue;
    savedEvidence.push({
      sequence: -Number(item.id),
      at: item.at,
      milestoneId: item.milestone_id,
      kind: item.kind,
      detail: text,
      ...(text.length < detail.length ? { truncated: true } : {}),
      ...(typeof item.detail.fingerprint === 'string' && versions.has(item.detail.fingerprint)
        ? { version: versionLabel(item.detail.fingerprint) }
        : {}),
    });
  }
  evidence.push(...savedEvidence.reverse());
  evidence.sort((a, b) => a.at - b.at || a.sequence - b.sequence);
  conversations.sort((a, b) => (a.messages[0]?.at ?? Infinity) - (b.messages[0]?.at ?? Infinity));
  const decisions = (
    await db.query<{ decisions: number; changes: number }>(
      `WITH choices AS (
       SELECT event->>'milestoneId' AS milestone,event->>'decisionId' AS decision,
         jsonb_build_array(event->>'chosen',event->>'rationale') AS chosen,
         row_number() OVER w AS n,lag(jsonb_build_array(event->>'chosen',event->>'rationale')) OVER w AS previous
       ${currentEvents} AND event->>'type'='decision.recorded'
       WINDOW w AS (PARTITION BY event->>'milestoneId',event->>'decisionId' ORDER BY sequence)
     ) SELECT count(DISTINCT (milestone,decision))::int AS decisions,
       count(*) FILTER (WHERE n>1 AND chosen IS DISTINCT FROM previous)::int AS changes FROM choices`,
      eventParams,
    )
  ).rows[0]!;
  const totals = (
    await db.query<{
      learner: number;
      assistant: number;
      interrupted: number;
      edits: number;
    }>(
      `WITH events AS (
       SELECT e.*, max(e.seq) FILTER (WHERE e.type='user_message') OVER
         (PARTITION BY e.session_id ORDER BY e.seq ROWS UNBOUNDED PRECEDING) AS input_id,
         max(e.seq) FILTER (WHERE e.type IN ('user_message','pbl_turn_retried')) OVER
         (PARTITION BY e.session_id ORDER BY e.seq ROWS UNBOUNDED PRECEDING) AS run_id
       FROM pbl_v3_roles r JOIN agent_sessions a ON a.id=r.session_id AND a.deleted_at IS NULL
       JOIN agent_session_events e ON e.session_id=r.session_id
       WHERE r.study_id=$1 AND ${currentRole}
      ) SELECT
       count(*) FILTER (WHERE e.type='user_message' AND jsonb_typeof(e.data->'text')='string'
         AND COALESCE(e.data->>'pblOpening','false')<>'true' AND e.data->>'pblRepairEvaluationId' IS NULL)::int AS learner,
       count(DISTINCT (e.session_id,COALESCE(e.input_id,e.seq))) FILTER (WHERE
         (e.type='message_end' AND e.data#>>'{message,role}'='assistant'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE
           WHEN jsonb_typeof(e.data#>'{message,content}')='array' THEN e.data#>'{message,content}' ELSE '[]'::jsonb END) p
           WHERE p->>'type'='text' AND COALESCE(p->>'text','')<>''))
         OR (e.type='pbl_learner_handoff' AND COALESCE(e.data->>'question','')<>'')
         OR (e.type='tool_execution_end' AND COALESCE(e.data->>'isError','false')<>'true'
           AND e.data->>'toolName' IN ('request_skill_review','request_learner_help','respond_to_learner')
           AND jsonb_array_length(CASE WHEN jsonb_typeof(e.data#>'{result,content}')='array' THEN e.data#>'{result,content}' ELSE '[]'::jsonb END)>0)
       )::int AS assistant,
       -- Worker claims/attempts can change while recovering one admitted run.
       -- Only a new input or explicit learner retry starts another report run;
       -- legacy openings without either marker use one session-local fallback.
       count(DISTINCT (e.session_id,COALESCE(e.run_id,0))) FILTER (WHERE e.type='session_interrupted' OR
         (e.type='session_end' AND e.data->>'status'='failed'))::int AS interrupted,
       (SELECT count(*)::int FROM pbl_v3_evidence WHERE study_id=$1 AND kind='file-edit' AND created_at>$2) AS edits
     FROM events e`,
      [id, cutoff!.decisionAt],
    )
  ).rows[0]!;
  return {
    formatVersion: REPORT_FORMAT_VERSION,
    journey: row.state.journey,
    responseLocale: (await responseLanguage(db, id))?.locale,
    summary: projectReportSummary(project.definition, row.state),
    facts: {
      learnerTurns: totals.learner,
      assistantTurns: totals.assistant,
      decisions: decisions.decisions,
      decisionChanges: decisions.changes,
      testRuns: counts['evaluation.recorded'] ?? 0,
      quizAttempts: counts['quiz.recorded'] ?? 0,
      fileEdits: totals.edits,
      interruptedRuns: totals.interrupted,
    },
    studyId: id,
    project: { id: project.ref.id, version: project.ref.version, title: project.definition.title },
    revision: row.revision,
    requiredComplete: canViewProjectReport(row.state),
    milestones: projectReportMilestones(project.definition, row.state),
    outcomes: projectReportOutcomes(project.definition, row.state),
    evidence,
    counts,
    conversations,
    truncated:
      truncated ||
      conversations.some((c) => c.truncated) ||
      evidence.some((e) => e.truncated === true),
  };
}

/** A short read-only snapshot keeps counts and excerpts consistent; completed projects are immutable. */
async function readReport(principal: OwnerPrincipal, id: string, evidenceOnly = false) {
  const store = await LearningStore.open(principal);
  const db = await store.pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await readReportSnapshot(store, db, principal, id, evidenceOnly);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

async function readReportSnapshot(
  store: LearningStore,
  db: PoolClient,
  principal: OwnerPrincipal,
  id: string,
  evidenceOnly: boolean,
) {
  const row = await store.get(id, principal.ownerId, db);
  if (!evidenceOnly && !canViewProjectReport(row.state))
    throw sandboxConflict(
      'Complete the final project reflection before viewing the report.',
      'WORKBENCH_ACCESS_DENIED',
    );
  const completionRevision = row.revision;
  if (evidenceOnly) return { report: await buildLearningEvidence(db, row), completionRevision };
  const active = await db.query(
    `SELECT 1 FROM pbl_v3_roles r JOIN agent_sessions a ON a.id=r.session_id
     WHERE r.study_id=$1 AND ${currentRole} AND a.deleted_at IS NULL AND a.status IN ('queued','running') LIMIT 1`,
    [id],
  );
  if (active.rows.length)
    throw sandboxConflict(
      'Wait for the final teaching response to finish before generating the report.',
      'PBL_REPORT_PENDING',
    );
  const saved = (
    await db.query<{ status: string; document: LearningReport | null; updated_at: Date }>(
      'SELECT status,document,updated_at FROM pbl_v3_reports WHERE study_id=$1 AND completion_revision=$2',
      [id, completionRevision],
    )
  ).rows[0];
  if (saved?.status === 'ready' && saved.document?.formatVersion === REPORT_FORMAT_VERSION) {
    const project = projectFor(row).definition;
    return {
      report: {
        ...saved.document,
        journey: row.state.journey,
        summary: projectReportSummary(project, row.state),
        milestones: projectReportMilestones(project, row.state),
        outcomes: projectReportOutcomes(project, row.state),
      },
      completionRevision,
    };
  }
  const evidence = await buildLearningEvidence(db, row);
  // Older requests had no frozen input. Only those need a manual retry
  // after expiry. A recoverable request stays pending until the worker settles it.
  const stale =
    saved?.status === 'generating' &&
    !saved.document &&
    Date.now() - saved.updated_at.getTime() > 120000;
  const report: LearningReport = {
    ...evidence,
    analysis: {
      status: stale
        ? 'failed'
        : saved?.status === 'generating'
          ? 'generating'
          : saved?.status === 'failed'
            ? 'failed'
            : 'not_generated',
      findings: [],
      omitted: evidence.truncated,
      canRetry: !saved || saved.status === 'ready' || saved.status === 'failed' || stale,
    },
  };
  return { report, completionRevision };
}

/** Facts come from durable events without requiring an execution environment or changing progress. */
export async function learningEvidence(
  principal: OwnerPrincipal,
  id: string,
): Promise<LearningReport> {
  return (await readReport(principal, id, true)).report;
}

/** Reading is always token-free; unfinished projects have no report surface. */
export async function learningReport(
  principal: OwnerPrincipal,
  id: string,
): Promise<LearningReport> {
  return (await readReport(principal, id)).report;
}

/** A new report request and its idempotency key commit together. */
export async function requestLearningReport(
  principal: OwnerPrincipal,
  id: string,
  key: string,
  signal: AbortSignal,
) {
  const { stageId } = await authorizeStudy(principal, id);
  const store = await LearningStore.open();
  const admission: StudyAdmission = {
    principal,
    courseId: stageId,
    command: { type: 'pbl_study', action: 'report', target: id, key },
  };
  let report: LearningReport | undefined;
  const { receipt } = await applyStudyCommand(store, admission, async () => {
    report = await generateLearningReport(
      principal,
      id,
      signal,
      (work) => {
        // The claim survives an interrupted process. Neither a disconnect nor
        // the lifetime of a web request owns the work after this point.
        void work().catch(() => createLogger('PBLReport').warn('Report save deferred'));
      },
      admission,
    );
  });
  return { receipt, report };
}

/** Persist the claim before scheduling analysis. Direct callers can wait for the result. */
export async function generateLearningReport(
  principal: OwnerPrincipal,
  id: string,
  signal: AbortSignal,
  schedule?: (work: () => Promise<void>) => void,
  admission?: StudyAdmission,
) {
  signal.throwIfAborted();
  const { report, completionRevision } = await readReport(principal, id);
  if (report.analysis?.status === 'ready' || report.analysis?.status === 'generating')
    return report;
  const store = await LearningStore.open(principal);
  const attempt = randomUUID();
  const claimed = await studyTransaction(store, admission, async (db) => {
    // Serialize only the short claim. No database lock is held during the model call.
    await db.query('SELECT id FROM pbl_v3_studies WHERE id=$1 AND owner_id=$2 FOR UPDATE', [
      id,
      principal.ownerId,
    ]);
    const current = await store.get(id, principal.ownerId, db);
    if (current.revision !== completionRevision || !canViewProjectReport(current.state))
      throw sandboxConflict(
        'Progress changed. Refresh before requesting a report.',
        'PROGRESS_CHANGED',
      );
    const claim = await db.query(
      `INSERT INTO pbl_v3_reports(study_id,completion_revision,attempt,status,document) VALUES($1,$2,$3,'generating',$5)
     ON CONFLICT(study_id) DO UPDATE SET completion_revision=$2,attempt=$3,status='generating',document=$5,updated_at=now()
     WHERE pbl_v3_reports.status='failed' OR (pbl_v3_reports.status='generating' AND pbl_v3_reports.document IS NULL AND pbl_v3_reports.updated_at<now()-interval '2 minutes')
       OR pbl_v3_reports.completion_revision<>$2
       OR (pbl_v3_reports.status='ready' AND COALESCE(pbl_v3_reports.document->>'formatVersion','')<>$4) RETURNING study_id`,
      [
        id,
        completionRevision,
        attempt,
        String(REPORT_FORMAT_VERSION),
        schedule ? JSON.stringify(report) : null,
      ],
    );
    if (!claim.rows.length) return false;
    // Only a new scheduled analysis needs a worker grant. A refusal rolls
    // back both the claim and its command key before any model call.
    if (schedule && current.project_author && current.project_author !== current.owner_id)
      await authorizeStudyWorker(db, current.owner_id, current.stage_id);
    return {
      ownerId: principal.ownerId,
      courseId: current.stage_id,
      sequence: current.state.lastSequence,
    };
  });
  if (!claimed) return learningReport(principal, id);
  const run = () => runAnalysis(store, claimed, attempt, report, schedule ? undefined : signal);
  if (!schedule) {
    await run();
    return learningReport(principal, id);
  }
  try {
    schedule(run);
  } catch (error) {
    await store.pool.query(
      "UPDATE pbl_v3_reports SET status='failed',document=NULL,updated_at=now() WHERE study_id=$1 AND attempt=$2 AND status='generating'",
      [id, attempt],
    );
    throw error;
  }
  return {
    ...report,
    analysis: { ...report.analysis!, status: 'generating' as const, canRetry: false },
  };
}

/** Commit only this attempt, and only for the same completed study. A
 * checkpoint may have advanced its revision without changing the evidence. */
async function runAnalysis(
  store: LearningStore,
  { ownerId, courseId, sequence }: { ownerId: string; courseId: string; sequence: number },
  attempt: string,
  report: LearningReport,
  signal?: AbortSignal,
) {
  const started = Date.now();
  const budget = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(90_000)]);
  let document: LearningReport | undefined;
  try {
    // Restoring the workspace can advance the revision without a new learning event.
    const pbl = { studyId: report.studyId, stepId: `report:${sequence}`, attemptId: attempt };
    // One budget covers model resolution and fallback, below the two-minute lease.
    const analysis = await abortable(
      withServiceCaller({ ownerId, courseId, pbl }, () =>
        analyzeLearningReport(ownerId, report, budget),
      ),
      budget,
    );
    document = {
      ...report,
      analysis: {
        ...analysis,
        omitted: report.truncated || analysis.omitted,
        status: 'ready',
        generatedAt: new Date().toISOString(),
        canRetry: false,
      },
    };
  } catch (error) {
    createLogger('PBLReport').warn('Analysis failed', {
      studyId: report.studyId,
      attempt,
      errorType: error instanceof Error ? error.name : 'UnknownError',
      aborted: budget.aborted,
      scheduled: !signal,
      durationMs: Date.now() - started,
    });
  }
  await store.pool.query(
    `UPDATE pbl_v3_reports r SET status=$3,
       document=jsonb_set($4::jsonb,'{revision}',to_jsonb(r.completion_revision)),updated_at=now()
     FROM pbl_v3_studies s
     WHERE r.study_id=$1 AND r.attempt=$2 AND r.status='generating'
       AND s.id=r.study_id AND s.owner_id=$5 AND NOT s.is_reset
       AND s.revision=r.completion_revision AND s.state->>'status'='completed'`,
    [
      report.studyId,
      attempt,
      document ? 'ready' : 'failed',
      document ? JSON.stringify(document) : null,
      ownerId,
    ],
  );
}

/** Recover one expired claim per pass, independent of sandbox lifetime.
 * Never start a model call for a ready or failed report, or one without
 * the input saved by an explicit request. */
export async function recoverLearningReport() {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const existing = await pool.query("SELECT to_regclass('pbl_v3_reports') IS NOT NULL AS ready");
  if (!existing.rows[0]?.ready) return;
  const attempt = randomUUID();
  const {
    rows: [claim],
  } = await pool.query<{
    owner_id: string;
    study_id: string;
    document: LearningReport;
    sequence: number;
  }>(
    `WITH expired AS (
       SELECT r.study_id, s.owner_id, (s.state->>'lastSequence')::int AS sequence FROM pbl_v3_reports r
       JOIN pbl_v3_studies s ON s.id=r.study_id AND s.revision=r.completion_revision
       WHERE r.status='generating' AND r.document IS NOT NULL
         AND r.updated_at < now() - interval '2 minutes'
         AND NOT s.is_reset AND s.state->>'status'='completed'
       ORDER BY r.updated_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED
     )
     UPDATE pbl_v3_reports r SET attempt=$1,updated_at=now()
       FROM expired e WHERE r.study_id=e.study_id
       RETURNING r.study_id, e.owner_id, r.document, e.sequence`,
    [attempt],
  );
  if (!claim) return;
  const store = await LearningStore.open();
  const principal = principalFromStoredOwner(claim.owner_id);
  let courseId: string;
  try {
    ({ stageId: courseId } = await authorizeStudy(principal, claim.study_id));
  } catch (error) {
    // Leave transient failures recoverable. A revoked course cannot be analyzed.
    if (!(error instanceof SandboxError && error.status === 404)) throw error;
    await pool.query(
      "UPDATE pbl_v3_reports SET status='failed',document=NULL,updated_at=now() WHERE study_id=$1 AND attempt=$2",
      [claim.study_id, attempt],
    );
    return;
  }
  await runAnalysis(
    store,
    { ownerId: claim.owner_id, courseId, sequence: claim.sequence },
    attempt,
    claim.document,
  );
}
