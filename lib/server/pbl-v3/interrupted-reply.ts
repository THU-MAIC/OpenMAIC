import type { Queryable } from '@openmaic/storage/agent-session/pg';
import type { AgentRole } from '@/lib/pbl/v3/domain/project/project-schema';
import { projectConversation } from './conversation';
import { readConversationHistory } from './conversation-history';

/** Rebuild the learner-visible reply at a fixed pre-retry cursor. The command writes only
 * its identifiers; the worker rereads the same words and receipts, never a later input. */
export async function readInterruptedReply(
  db: Queryable,
  sessionId: string,
  role: AgentRole,
  through: number,
  status: 'failed' | 'cancelled',
) {
  const events = await readConversationHistory(db, sessionId, through, 1000);
  const start = events.findLastIndex(
    (event) => event.type === 'user_message' || event.type === 'pbl_stage_entered',
  );
  const input = events[start];
  if (!input || input.type !== 'user_message') return;
  const turn = events.slice(start);
  const dispatch = turn.findLast((event) => event.type === 'pbl_turn_retried');
  const command = dispatch?.data as { pblRetryCommandId?: string } | undefined;
  const reply = projectConversation(turn, role, false, status).at(-1);
  if (
    !reply ||
    reply.speaker !== role ||
    reply.inputId !== input.id ||
    reply.status !== status ||
    (dispatch &&
      (!command?.pblRetryCommandId || reply.retryCommandId !== command.pblRetryCommandId))
  )
    return;
  const text = reply.parts.flatMap((part) =>
    part.kind === 'text' && part.text.trim() ? [part.text] : [],
  );
  const tools = reply.parts.flatMap((part) =>
    part.kind === 'tool' && part.status === 'succeeded' && part.name
      ? [{ id: part.id.replace(/^tool-\d+-/, ''), name: part.name, result: part.result }]
      : [],
  );
  // A directly stopped input also owns its pending / thinking-only row. Keep its identity
  // on requeue, even when there is no previous answer to quote to the model.
  if (!text.length && !tools.length && !reply.pausedByLearner) return;
  const displayCursor = reply.displayCursor;
  const point = reply.parts.findIndex((part) => part.id === displayCursor?.partId);
  const displayedEnding =
    !displayCursor || (displayCursor.partId !== null && point < 0)
      ? undefined
      : reply.parts
          .slice(0, point + 1)
          .flatMap((part, index) =>
            part.kind === 'text'
              ? [index === point ? part.text.slice(0, displayCursor.offset) : part.text]
              : [],
          )
          .join('\n\n')
          .slice(-512)
          .toWellFormed();
  return { inputId: input.id, replyId: reply.id, text, tools, displayCursor, displayedEnding };
}
