import 'server-only';
import type { Queryable } from '@openmaic/storage/agent-session/pg';
import type { PersistedAgentSessionEvent } from '@openmaic/storage';
import type { LearningView } from '@/lib/pbl/v3/types';
import { SESSION_INTERRUPT_REASONS, SESSION_RESUME_REASONS } from '@/lib/agent-runtime/lifecycle';

export const CONVERSATION_BYTES = 512 * 1024;

type HistorySource = NonNullable<LearningView['conversationHistory']>[number];

/** List saved conversations for the whole study without loading their messages. */
export async function readConversationSources(
  db: Queryable,
  studyId: string,
  ownerId: string,
  activeSessionId?: string,
): Promise<HistorySource[]> {
  const { rows } = await db.query<Omit<HistorySource, 'milestoneId'> & { contextKey: string }>(
    `SELECT r.session_id AS "sessionId", r.role, r.context_key AS "contextKey", e.seq AS through
     FROM pbl_v3_roles r JOIN agent_sessions a ON a.id=r.session_id
     CROSS JOIN LATERAL (
       SELECT seq FROM agent_session_events WHERE session_id=a.id ORDER BY seq DESC LIMIT 1
     ) e
     WHERE r.study_id=$1 AND a.owner_id=$2 AND a.deleted_at IS NULL
     ORDER BY (r.session_id=$3) DESC NULLS LAST, r.context_key DESC,
       CASE r.role WHEN 'discussion' THEN 1 WHEN 'planner' THEN 2 WHEN 'coder' THEN 3 ELSE 4 END`,
    [studyId, ownerId, activeSessionId ?? null],
  );
  return rows.map(({ contextKey, through, ...source }) => ({
    ...source,
    through: Number(through),
    ...(contextKey === 'project' ? {} : { milestoneId: contextKey }),
  }));
}

// A public topic can be the only visible part of a reasoning item. Private
// provider metadata, empty stops and tool calls must not displace that card.
const visibleContent = (alias: string) => `${alias}.data->'message'->'content' @?
  '$[*] ? ((@.type == "text" && @.text != "") ||
           (@.type == "thinking" && (@.thinking != "" ||
             (@.headline.locale.type() == "string" && @.headline.text like_regex "[^[:space:]]"))))'`;

// Compact snapshots before pagination, against a fixed high-water mark. Applying
// the cursor first would replay older snapshots of the same message on each page.
// Seed the input window with its preceding durable user anchor once. Looking up
// the owner of every raw update separately makes a long streamed turn quadratic.
const historyWindow = (live = false) => `WITH boundary AS (
  SELECT COALESCE((SELECT seq FROM agent_session_events
    WHERE session_id=$1 AND seq<=$2 AND type='user_message' ORDER BY seq DESC LIMIT 1),0) AS first
), raw AS (
  SELECT e.seq,e.attempt,e.type
  FROM agent_session_events e JOIN agent_sessions a ON a.id=e.session_id
  ${live ? 'CROSS JOIN boundary b' : ''}
  WHERE e.session_id=$1 AND e.seq<=$2 AND a.deleted_at IS NULL
  ${
    live
      ? `AND (e.seq>=b.first OR e.seq IN (SELECT seq FROM agent_session_events
    WHERE session_id=$1 AND seq<b.first ORDER BY seq DESC LIMIT $3))`
      : ''
  }
), input_anchor AS (
  SELECT COALESCE((SELECT seq FROM agent_session_events
    WHERE session_id=$1 AND seq<(SELECT min(seq) FROM raw) AND type='user_message'
    ORDER BY seq DESC LIMIT 1),0) AS seq
), message_anchor AS (
  SELECT seq,attempt,type FROM agent_session_events
  WHERE session_id=$1 AND seq<(SELECT min(seq) FROM raw)
    AND type IN ('message_start','message_end') ORDER BY seq DESC LIMIT 1
), framed AS (
  SELECT e.*,
    max(e.seq) FILTER (WHERE e.type IN ('user_message','pbl_turn_retried','pbl_stage_entered'))
      OVER (ORDER BY e.seq) AS turn_seq,
    min(e.seq) FILTER (WHERE e.type IN ('user_message','pbl_turn_retried','pbl_stage_entered'))
      OVER (ORDER BY e.seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS next_turn_seq,
    max(e.seq) FILTER (WHERE e.type IN ('user_message','pbl_turn_retried','pbl_stage_entered','pbl_turn_paused'))
      OVER (ORDER BY e.seq) AS stop_seq,
    COALESCE(max(e.seq) FILTER (WHERE e.type='user_message') OVER (ORDER BY e.seq),
      ${live ? 'anchor.seq' : '0'}) AS input_id,
    GREATEST(
      COALESCE(max(e.seq) FILTER (WHERE e.type='message_start') OVER (
        PARTITION BY e.attempt ORDER BY e.seq),${live ? "CASE WHEN m.attempt=e.attempt AND m.type='message_start' THEN m.seq ELSE 0 END" : '0'}),
      COALESCE(max(e.seq+1) FILTER (WHERE e.type='message_end') OVER (
        PARTITION BY e.attempt ORDER BY e.seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),${live ? "CASE WHEN m.attempt=e.attempt AND m.type='message_end' THEN m.seq+1 ELSE 0 END" : '0'})
    ) AS message_id
  FROM raw e ${live ? 'CROSS JOIN input_anchor anchor LEFT JOIN message_anchor m ON true' : ''}
), snapshots AS (
  SELECT DISTINCT ON (attempt,message_id) seq,attempt,message_id FROM framed
  WHERE type IN ('message_start','message_update','message_end')
  ORDER BY attempt,message_id,seq DESC
), interrupted_text AS (
  -- An aborted provider frame can close empty after streaming visible words. Keep the
  -- last such text in its own message, even after a different message has arrived.
  SELECT prior.seq FROM snapshots s
  JOIN agent_session_events e ON e.session_id=$1 AND e.seq=s.seq
    AND e.type='message_end' AND e.data->'message'->>'stopReason' IN ('aborted','error')
    AND (e.data->'message'->'content' @? '$[*] ? (@.type == "text" && @.text != "")') IS NOT TRUE
  CROSS JOIN LATERAL (SELECT seq FROM agent_session_events
    WHERE session_id=$1 AND attempt=s.attempt AND seq>=s.message_id AND seq<s.seq
      AND type IN ('message_start','message_update') AND data->'message'->>'role'='assistant'
      AND data->'message'->'content' @? '$[*] ? (@.type == "text" && @.text != "")'
    ORDER BY seq DESC LIMIT 1) prior
), recent AS (
  SELECT f.* FROM framed f WHERE ($5::bigint IS NULL OR f.seq<$5)
    AND (f.type NOT IN ('message_start','message_update','message_end')
      OR f.seq IN (SELECT seq FROM snapshots UNION ALL SELECT seq FROM interrupted_text))
  ORDER BY f.seq DESC LIMIT $3
)${
  live
    ? `, retry_anchor AS (
  -- Both a fresh host input and a requeue of the same input can carry the command receipt.
  -- A subsequent ordinary input, or a legacy retry without a receipt, ends its scope.
  SELECT latest.seq FROM (SELECT max(seq) AS seq FROM raw
    WHERE type IN ('user_message','pbl_turn_retried')) latest
  JOIN agent_session_events e ON e.session_id=$1 AND e.seq=latest.seq
  WHERE $6::boolean AND jsonb_typeof(e.data->'pblRetryCommandId')='string' AND e.data->>'pblRetryCommandId'<>''
), retry_frames AS (
  -- The preceding worker boundary, the reply's actual start, and its possible end.
  -- A clean step handoff continues the same reply and cannot evict its start.
  SELECT r.seq FROM retry_anchor a JOIN raw r ON r.seq>a.seq
  JOIN agent_session_events e ON e.session_id=$1 AND e.seq=r.seq
  WHERE r.type IN ('session_start','session_resumed','session_interrupted','session_end')
    AND (r.type<>'session_resumed' OR e.data->>'reason' IS DISTINCT FROM '${SESSION_RESUME_REASONS.cleanHandoff}')
    AND (r.type<>'session_interrupted' OR e.data->>'reason' IS DISTINCT FROM '${SESSION_INTERRUPT_REASONS.cleanHandoff}')
  ORDER BY r.seq DESC LIMIT 3
)`
    : ''
}, superseded AS (
  -- One accepted replacement per old input. Expose its verified display cutoff even
  -- when a historical page starts or ends on the other side of the handoff.
  SELECT f.input_id,e.data->'displayCursor' AS cursor,e.data->'hiddenFrom' AS hidden_from,e.data->'visiblePartIds' AS visible_parts
  FROM framed f JOIN agent_session_events e ON e.session_id=$1 AND e.seq=f.seq
  WHERE f.type='pbl_turn_paused' AND e.data ? 'supersededBy' AND (e.data ? 'displayCursor' OR e.data ? 'hiddenFrom')
), sized AS (
  SELECT r.*,e.ts,e.data,s.cursor AS superseded_cursor,s.hidden_from,s.visible_parts,
    CASE WHEN c.data->'pblContinueInputId'=to_jsonb(r.input_id)
      THEN jsonb_build_object('replyId',c.data->'pblContinueReplyId','commandId',c.data->'pblRetryCommandId',
        'displayCursor',c.data->'displayCursor')
      END AS continuation,
    CASE WHEN n.data->'pblContinueInputId'=to_jsonb(r.input_id)
      THEN n.data->'pblContinueReplyId' END AS source_reply,
    CASE WHEN p.seq IS NOT NULL THEN r.turn_seq END AS paused_turn,
    p.data->'displayCursor' AS display_cursor,
    octet_length(e.data::text) AS bytes,
    (e.data->'message'->>'role'='assistant' AND ${visibleContent('e')}) AS assistant
  FROM ${
    live
      ? `(SELECT * FROM recent UNION SELECT * FROM framed
    WHERE seq=(SELECT max(seq) FROM framed WHERE type='user_message')
    OR seq IN (SELECT seq FROM retry_anchor UNION ALL SELECT seq FROM retry_frames)
    OR ($6::boolean AND seq=(SELECT e.seq FROM agent_session_events e
      WHERE e.session_id=$1 AND e.seq<=$2
        AND e.type IN ('message_start','message_update','message_end')
        AND e.data->'message'->>'role'='assistant' AND ${visibleContent('e')}
        ORDER BY e.seq DESC LIMIT 1)))`
      : 'recent'
  } r JOIN agent_session_events e ON e.session_id=$1 AND e.seq=r.seq
  LEFT JOIN superseded s ON s.input_id=r.input_id
  -- Only the bounded output rows need control data. The window keys keep a page boundary
  -- or an omitted message body from changing the owner of a continuation or learner stop.
  LEFT JOIN agent_session_events c ON c.session_id=$1 AND c.seq=r.turn_seq AND c.type='pbl_turn_retried'
  LEFT JOIN agent_session_events n ON n.session_id=$1 AND n.seq=r.next_turn_seq AND n.type='pbl_turn_retried'
    AND jsonb_typeof(n.data->'pblRetryCommandId')='string' AND n.data->>'pblRetryCommandId'<>''
  LEFT JOIN agent_session_events p ON p.session_id=$1 AND p.seq=r.stop_seq AND p.type='pbl_turn_paused'
    AND p.data->'inputSeq'=to_jsonb(r.input_id) AND p.data->'turnSeq'=to_jsonb(r.turn_seq)
)`;

// Project the verified prefix once per affected input/page, independent of the number
// of raw events or part IDs in it. No transcript text is duplicated in this metadata.
const visiblePartsOnPage =
  'CASE WHEN row_number() OVER (PARTITION BY input_id ORDER BY seq)=1 THEN visible_parts END';

type EventRow = {
  id: number;
  ts: string | number;
  attempt: number;
  type: string;
  data: unknown;
};
const eventsFrom = (rows: EventRow[]): PersistedAgentSessionEvent[] =>
  rows.map((event) => ({ ...event, ts: Number(event.ts) }));

/** Bound every earlier message and event; only the newest assistant snapshot is exempt. */
export async function readConversationHistory(
  db: Queryable,
  sessionId: string,
  through: number,
  limit: number,
  preserveLatest = true,
): Promise<PersistedAgentSessionEvent[]> {
  const result = await db.query<EventRow>(
    `${historyWindow(true)}, protected AS (
       SELECT *,COALESCE(seq=(SELECT max(seq) FROM sized WHERE assistant),false)
         AND $6::boolean AND seq>COALESCE((SELECT max(seq) FROM framed WHERE type='user_message'),0)
         AS current_reply FROM sized
     ), bounded AS (
       SELECT *,sum(CASE WHEN NOT current_reply AND bytes<=$4 THEN bytes ELSE 0 END)
         OVER (ORDER BY seq DESC) AS total FROM protected
     ) SELECT seq AS id,ts,attempt,type,
       (CASE WHEN current_reply OR (bytes<=$4 AND total<=$4) THEN data ELSE jsonb_build_object(
         'pblContentOmitted',true,'toolName',left(data->>'toolName',100),
         'toolCallId',left(data->>'toolCallId',200),'isError',data->'isError',
         'status',data->'status','pblOpening',data->'pblOpening','pblRepairEvaluationId',data->'pblRepairEvaluationId',
         'pblTaskSequence',data->'pblTaskSequence',
         'pblRetryCommandId',data->'pblRetryCommandId','previousStatus',data->'previousStatus',
         'pblContinueInputId',data->'pblContinueInputId','pblContinueReplyId',data->'pblContinueReplyId',
         'reason',CASE WHEN type='session_interrupted' AND data->>'reason'='${SESSION_INTERRUPT_REASONS.cleanHandoff}'
           THEN data->'reason' END) END)
       || jsonb_build_object('pblMessageId',CASE WHEN assistant THEN message_id ELSE NULL END,
         'pblInputId',input_id,'pblContinuation',continuation,'pblSourceReply',source_reply,'pblPausedTurn',paused_turn,'pblDisplayCursor',display_cursor,'pblSupersededCursor',superseded_cursor,'pblHiddenFrom',hidden_from,'pblVisibleParts',${visiblePartsOnPage},
         'pblHistoryBefore',seq=(SELECT min(seq) FROM sized)
           AND EXISTS(SELECT 1 FROM agent_session_events
             WHERE session_id=$1 AND seq<(SELECT min(seq) FROM recent))) AS data
     FROM bounded ORDER BY seq`,
    [sessionId, through, limit, CONVERSATION_BYTES, null, preserveLatest],
  );
  return eventsFrom(result.rows);
}

/** Explicit history reads return whole records, one oversized record at a time if necessary. */
export async function readConversationPage(
  db: Queryable,
  sessionId: string,
  through: number,
  before: number | null,
) {
  const limit = 80;
  const result = await db.query<EventRow & { next_before: number | null }>(
    `${historyWindow()}, budgeted AS (
       SELECT *,row_number() OVER (ORDER BY seq DESC) AS n,
         sum(bytes) OVER (ORDER BY seq DESC) AS total FROM sized
     ), selected AS (
       SELECT * FROM budgeted WHERE n<=$6 AND (n=1 OR total<=$4)
     ) SELECT seq AS id,ts,attempt,type,
       data || jsonb_build_object('pblMessageId',CASE WHEN assistant THEN message_id ELSE NULL END,
         'pblInputId',input_id,'pblContinuation',continuation,'pblSourceReply',source_reply,'pblPausedTurn',paused_turn,'pblDisplayCursor',display_cursor,'pblSupersededCursor',superseded_cursor,'pblHiddenFrom',hidden_from,'pblVisibleParts',${visiblePartsOnPage}) AS data,
       CASE WHEN EXISTS(SELECT 1 FROM budgeted WHERE seq<(SELECT min(seq) FROM selected))
         THEN (SELECT min(seq) FROM selected) ELSE NULL END AS next_before
     FROM selected ORDER BY seq`,
    [sessionId, through, limit + 1, CONVERSATION_BYTES, before, limit],
  );
  return {
    events: eventsFrom(result.rows.map(({ next_before: _cursor, ...event }) => event)),
    nextBefore: result.rows[0]?.next_before == null ? null : Number(result.rows[0].next_before),
  };
}
