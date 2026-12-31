/**
 * What an owner reads of its workbench conversations: the list, the state of
 * one, and its event log as it grows. Another owner's conversation, a deleted
 * one and a project-learning one, which shares the tables, read as missing.
 */
import {
  AGENT_SESSION_LIFECYCLE,
  type AgentSessionStatus,
  type PersistedAgentSessionEvent,
} from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { AskUserQuestion } from '@/lib/server/agent-runtime/ask-user';
import { sessionQueueWait } from '@/lib/server/agent-runtime/queue-signal';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import type { FrameRead } from '@/lib/server/generation/run/stream';

/** SQL twin of {@link isPBLRoleSession}: the conversations that are the resource. */
export const IS_WORKBENCH_SESSION = `execution_policy IS NULL AND NOT starts_with(id, 'pbl-role-')`;

/** Where a page of the list ends: the last conversation on it, in list order. */
export interface SessionListPosition {
  /** `activity_at` in microseconds since 1970, as exact as it is stored. */
  readonly activity: number;
  readonly id: string;
}

export interface SessionSummary {
  readonly id: string;
  readonly seq: number;
  readonly title: string | null;
  readonly prompt: string;
  readonly status: AgentSessionStatus;
  readonly awaitingAnswer: boolean;
  readonly courseId: string;
  readonly existingCourse: boolean;
  readonly skill?: string;
  readonly createdAt: number;
  readonly activityAt: number;
}

interface SummaryRow extends Record<string, unknown> {
  id: string;
  seq: number;
  title: string | null;
  prompt: string;
  status: AgentSessionStatus;
  awaiting_answer: boolean;
  stage_id: string;
  existing_course: boolean;
  skill_id: string | null;
  created: string;
  activity: string;
}

const micros = (column: string) => `(extract(epoch FROM ${column}) * 1000000)::bigint`;

/** What a conversation started without a word is known by: its files, or the elements it named. */
const OPENING_NAMES = `
  SELECT string_agg(COALESCE(part->>'originalName', part->>'label'), ', ' ORDER BY place)
    FROM (SELECT data FROM agent_session_events
           WHERE session_id = sessions.id AND type = '${AGENT_SESSION_LIFECYCLE.userMessage}'
           ORDER BY seq LIMIT 1) opening,
         jsonb_array_elements(COALESCE(data->'materials', data->'elementRefs', '[]'))
           WITH ORDINALITY AS parts (part, place)`;

/** What a {@link SummaryRow} selects of `sessions`, but its `seq`, with the length of the prompt as `$1`. */
const SUMMARY_COLUMNS = `
  id, NULLIF(title, '') AS title,
  left(COALESCE(NULLIF(prompt, ''), (${OPENING_NAMES}), ''), $1) AS prompt,
  status, stage_id, existing_course, skill_id,
  open_question_seq IS NOT NULL AND status NOT IN ('queued', 'running') AS awaiting_answer,
  ${micros('created_at')} AS created, ${micros('activity_at')} AS activity`;

const summary = (row: SummaryRow): SessionSummary => ({
  id: row.id,
  seq: Number(row.seq),
  title: row.title,
  prompt: row.prompt,
  status: row.status,
  awaitingAnswer: row.awaiting_answer,
  courseId: row.stage_id,
  existingCourse: row.existing_course,
  ...(row.skill_id ? { skill: row.skill_id } : {}),
  createdAt: Math.floor(Number(row.created) / 1000),
  activityAt: Math.floor(Number(row.activity) / 1000),
});

/** The database, once it has the tables. */
async function database(): Promise<Queryable> {
  await getAgentSessionStore();
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return pool as unknown as Queryable;
}

/** A page of the owner's conversations, the last active first, and where the next one starts. */
export async function listSessions(
  ownerId: string,
  {
    limit,
    after,
    promptLength,
  }: { limit: number; after?: SessionListPosition; promptLength: number },
): Promise<{ sessions: SessionSummary[]; next?: SessionListPosition }> {
  const { rows } = await (
    await database()
  ).query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS}, summary_seq AS seq
       FROM agent_sessions AS sessions
      WHERE owner_id = $2 AND deleted_at IS NULL AND ${IS_WORKBENCH_SESSION}
        AND ($3::bigint IS NULL OR (${micros('activity_at')}, id COLLATE "C") < ($3::bigint, $4::text))
      ORDER BY activity_at DESC, id COLLATE "C" DESC
      LIMIT $5`,
    // One more than asked for says whether another page follows.
    [promptLength, ownerId, after?.activity ?? null, after?.id ?? '', limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    sessions: page.map(summary),
    ...(rows.length > limit && last
      ? { next: { activity: Number(last.activity), id: last.id } }
      : {}),
  };
}

export interface SessionState extends SessionSummary {
  readonly question?: AskUserQuestion & { readonly seq: number };
  readonly error?: { readonly message: string; readonly errorCode?: string };
  readonly cancelRequested: boolean;
  readonly queueWait: boolean;
}

/** One statement, so the state is that of the log at its `seq`. Null for one the owner lacks. */
export async function readSession(
  ownerId: string,
  id: string,
  promptLength: number,
): Promise<SessionState | null> {
  if (isPBLRoleSession(id)) return null;
  const { rows } = await (
    await database()
  ).query<
    SummaryRow & {
      error: string | null;
      error_code: string | null;
      cancel_requested: boolean;
      question_seq: number | null;
      question: AskUserQuestion | null;
    }
  >(
    `SELECT ${SUMMARY_COLUMNS}, error, cancel_requested_at IS NOT NULL AS cancel_requested,
            CASE WHEN error IS NOT NULL THEN
              (SELECT data->>'errorCode' FROM agent_session_events
                WHERE session_id = sessions.id AND type = 'session_end'
                ORDER BY seq DESC LIMIT 1) END AS error_code,
            open_question_seq AS question_seq,
            (SELECT data FROM agent_session_events
              WHERE session_id = sessions.id AND seq = sessions.open_question_seq) AS question,
            (SELECT COALESCE(max(seq), 0) FROM agent_session_events
              WHERE session_id = sessions.id) AS seq
       FROM agent_sessions AS sessions
      WHERE id = $3 AND owner_id = $2 AND execution_policy IS NULL AND deleted_at IS NULL`,
    [promptLength, ownerId, id],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ...summary(row),
    ...(row.awaiting_answer && row.question
      ? { question: { ...row.question, seq: Number(row.question_seq) } }
      : {}),
    ...(row.error
      ? {
          error: {
            message: row.error,
            ...(row.error_code ? { errorCode: row.error_code } : {}),
          },
        }
      : {}),
    cancelRequested: row.cancel_requested,
    queueWait: row.status === 'queued' && (await sessionQueueWait(await getAgentSessionStore())),
  };
}

export type SessionFrame =
  | { type: 'event'; event: PersistedAgentSessionEvent; phase: 'backlog' | 'live' }
  /** Everything up to `seq` has been sent; live events follow. */
  | { type: 'caught_up'; from: number; seq: number }
  /** The owner has the conversation no longer: nothing follows. */
  | { type: 'gone' };

const PAGE = 500;

/**
 * The conversation's events after `after`, in order. Whose it is is looked up
 * with every read, so a stream does not outlive a deletion or a claim of its
 * owner by more than one. The log of a deleted conversation is not read; only
 * the event that says it was deleted is.
 */
export function readSessionFrames(
  ownerId: string,
  id: string,
  after: number,
): FrameRead<SessionFrame> {
  let cursor = after;
  let caughtUp = false;
  /** What the last read had no room to send, so its page is not read twice. */
  let rest: PersistedAgentSessionEvent[] = [];
  return async (write) => {
    const store = await getAgentSessionStore();
    const send = (event: PersistedAgentSessionEvent) => {
      if (!write({ type: 'event', event, phase: caughtUp ? 'live' : 'backlog' })) return false;
      cursor = event.id;
      return true;
    };
    const { rows } = await (
      await database()
    ).query<{ deleted: boolean; seq: number | null; ts: string; attempt: number; data: unknown }>(
      `SELECT sessions.deleted_at IS NOT NULL AS deleted, last.seq, last.ts, last.attempt, last.data
         FROM agent_sessions AS sessions
         LEFT JOIN agent_session_events AS last
           ON sessions.deleted_at IS NOT NULL
          AND last.session_id = sessions.id AND last.seq = sessions.summary_seq
        WHERE sessions.id = $1 AND sessions.owner_id = $2 AND sessions.execution_policy IS NULL`,
      [id, ownerId],
    );
    const session = rows[0];
    if (!session || session.deleted) {
      if (session?.seq && session.seq > cursor) {
        const { seq, ts, attempt, data } = session;
        const type = AGENT_SESSION_LIFECYCLE.sessionUpdated;
        if (!send({ id: seq, ts: Number(ts), attempt, type, data })) return;
      }
      write({ type: 'gone' });
      return;
    }
    const sendAll = (events: PersistedAgentSessionEvent[]) => {
      const refused = events.findIndex((event) => !send(event));
      rest = refused < 0 ? [] : events.slice(refused);
      return refused < 0;
    };
    if (!sendAll(rest)) return;
    for (;;) {
      const page = await store.readEventsAfterForReplay(id, cursor, PAGE);
      if (!sendAll(page.events)) return;
      // The page as it was before updates were left out of it.
      if (page.scanned < PAGE) break;
    }
    if (!caughtUp) caughtUp = write({ type: 'caught_up', from: after, seq: cursor });
  };
}
