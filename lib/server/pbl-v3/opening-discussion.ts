import 'server-only';
import type { Queryable } from '@openmaic/storage/agent-session/pg';

type Speaker = 'learner' | 'mentor';

interface OpeningDiscussionOptions {
  speaker?: Speaker;
  /** Literal, case-insensitive substring. An empty query browses from the beginning. */
  query?: string;
  /** Sequence of the last returned event for this search. */
  after?: number;
}

const pageSize = 4;
const excerptChars = 320;

// Read only completed public text blocks. A streamed partial reply, tool payload or
// lossy teaching-context checkpoint cannot stand in for an original quotation.
const mentorText = `SELECT block #>> '{}' AS body
  FROM jsonb_path_query(e.data, '$.message.content[*] ? (@.type == "text" && @.text.type() == "string").text') block`;
const learnerText = `SELECT e.data->>'text' AS body WHERE jsonb_typeof(e.data->'text')='string'`;

/**
 * The recap runner supplies its verified study/owner/milestone; the model can choose
 * only the speaker, literal text and cursor. Opening dialogue never changes a decision.
 */
export async function readOpeningDiscussion(
  db: Queryable,
  scope: { studyId: string; ownerId: string; milestoneId: string },
  options: OpeningDiscussionOptions = {},
) {
  const { speaker = 'learner', query = '', after = 0 } = options;
  const learner = speaker === 'learner';
  const { rows } = await db.query<{
    sessionId: string;
    sequence: number;
    /** Excerpt of the first matching public text block in this event. */
    text: string;
    /** This block exceeded the excerpt budget. Other blocks are independent. */
    clipped: boolean;
  }>(
    `SELECT a.id AS "sessionId",e.seq AS sequence,
       substring(hit.body FROM greatest(1,least(hit.at-64,length(hit.body)-$7+1)) FOR $7) AS text,
       length(hit.body)>$7 AS clipped
     FROM pbl_v3_studies s
     JOIN pbl_v3_roles r ON r.study_id=s.id AND r.role='discussion' AND r.context_key=$3
     JOIN agent_sessions a ON a.id=r.session_id AND a.owner_id=s.owner_id AND a.deleted_at IS NULL
     JOIN agent_session_events e ON e.session_id=a.id
     CROSS JOIN LATERAL (
       SELECT body,strpos(lower(body),lower($5)) AS at
       FROM (${learner ? learnerText : mentorText}) original
       WHERE btrim(body)<>'' AND strpos(lower(body),lower($5))>0 LIMIT 1
     ) hit
     WHERE s.id=$1 AND s.owner_id=$2 AND NOT s.is_reset AND s.state->>'journey'='four-stage'
       AND s.state#>>'{position,milestoneId}'=$3
       AND e.seq>$4 AND ${
         learner
           ? `e.type='user_message' AND e.data->>'pblOpening' IS DISTINCT FROM 'true'
            AND e.data->>'pblRepairEvaluationId' IS NULL`
           : `e.type='message_end' AND e.data->'message'->>'role'='assistant'
            AND e.data->'message'->>'stopReason' IN ('stop','toolUse')`
       }
     ORDER BY e.seq LIMIT $6`,
    [
      scope.studyId,
      scope.ownerId,
      scope.milestoneId,
      after,
      query.trim(),
      pageSize + 1,
      excerptChars,
    ],
  );
  const excerpts = rows.slice(0, pageSize).map((row) => ({ ...row, speaker }));
  return {
    milestoneId: scope.milestoneId,
    excerpts,
    nextAfter: rows.length > pageSize ? excerpts[pageSize - 1]!.sequence : null,
  };
}
