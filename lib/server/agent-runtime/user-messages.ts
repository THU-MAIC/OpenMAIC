import type { AgentSessionUserMessage } from '@openmaic/storage';
import type { PgAgentSessionStore } from '@openmaic/storage/agent-session/pg';
import { HOST_AGENT_LIFECYCLE } from '@/lib/agent-runtime/lifecycle';

export interface AgentUserMessageWithElementRefs extends AgentSessionUserMessage {
  elementRefs?: unknown[];
  /** Server-created PBL stage entry, never learner feedback. */
  pblOpening?: boolean;
  pblResumingOpening?: boolean;
  pblReconnectedOpening?: boolean;
  /** Explicit retry of this input's visible reply, frozen just before its control event. */
  pblContinuation?: { through: number; replyId: string; previousStatus: 'failed' | 'cancelled' };
  /** Server-created implementation repair for this formal test receipt. */
  pblRepairEvaluationId?: string;
  /** PBL interface locale, not message text or evidence of learner understanding. */
  pblUiLocale?: string;
}

export interface DetachedSessionSkill {
  skillName: string;
  throughMessageSeq: number;
}

/**
 * Read user messages from their authoritative event JSON. The storage package's
 * compatibility projection currently omits elementRefs even though it persists
 * them, so the application runner uses this adapter until that surface catches up.
 */
export async function listAgentUserMessages(
  store: Pick<PgAgentSessionStore, 'readEventsAfter' | 'listUserMessages'>,
  sessionId: string,
): Promise<AgentUserMessageWithElementRefs[]> {
  return (await readAgentMessageLog(store, sessionId)).messages;
}

/** Read recovery receipts with their message boundary, including after a restart. */
export async function readAgentMessageLog(
  store: Pick<PgAgentSessionStore, 'readEventsAfter' | 'listUserMessages'>,
  sessionId: string,
): Promise<{
  messages: AgentUserMessageWithElementRefs[];
  detachedSkills: DetachedSessionSkill[];
  openingMessageSeq?: number;
  /**
   * Reason of the interruption the log ENDS on, when the last run-boundary
   * event is a `session_interrupted`. A run that crashed leaves no event, so
   * its own `session_start` / `session_resumed` is the last boundary and this
   * stays absent — an older clean handoff is never mistaken for this one.
   */
  lastInterruptedReason?: string;
}> {
  // Lightweight runner fakes and compatibility implementations may expose only
  // the old projection. Production PgAgentSessionStore always takes the event path.
  if (typeof store.readEventsAfter !== 'function') {
    return { messages: await store.listUserMessages(sessionId), detachedSkills: [] };
  }
  const messages: AgentUserMessageWithElementRefs[] = [];
  const detachedSkills: DetachedSessionSkill[] = [];
  // A stopped opening remains retryable until the learner chooses a different input.
  let pausedOpeningSeq: number | undefined;
  let priorRunSeen = false;
  let openingMessageSeq: number | undefined;
  // The last run-boundary event, with its reason. A resume reads this to tell
  // a clean step-boundary handoff from a crash: a crash leaves NO event at all,
  // so its own run's `session_start` / `session_resumed` is the last boundary.
  // Only an interruption that actually ENDS the log is evidence of a clean
  // handoff — an older one belongs to a run that already resumed and ended.
  let lastRunBoundary: { type: string; reason?: string } | undefined;
  let cursor = 0;
  for (;;) {
    const events = await store.readEventsAfter(sessionId, cursor, 500);
    for (const event of events) {
      if (
        event.type === HOST_AGENT_LIFECYCLE.sessionStart ||
        event.type === HOST_AGENT_LIFECYCLE.sessionResumed ||
        event.type === HOST_AGENT_LIFECYCLE.sessionEnd ||
        event.type === HOST_AGENT_LIFECYCLE.sessionInterrupted
      ) {
        priorRunSeen = true;
        const boundaryData =
          event.data && typeof event.data === 'object' && !Array.isArray(event.data)
            ? (event.data as Record<string, unknown>)
            : {};
        lastRunBoundary = {
          type: event.type,
          ...(typeof boundaryData.reason === 'string' ? { reason: boundaryData.reason } : {}),
        };
      }
      const data =
        event.data && typeof event.data === 'object' && !Array.isArray(event.data)
          ? (event.data as Record<string, unknown>)
          : {};
      if (sessionId.startsWith('pbl-role-') && event.type === 'pbl_turn_retried') {
        const input = messages.at(-1);
        if (input) {
          delete input.pblContinuation;
          if (
            data.pblContinueInputId === input.seq &&
            typeof data.pblContinueReplyId === 'string' &&
            (data.previousStatus === 'failed' || data.previousStatus === 'cancelled')
          )
            input.pblContinuation = {
              through: event.id - 1,
              replyId: data.pblContinueReplyId,
              previousStatus: data.previousStatus,
            };
        }
      }
      if (
        event.type === HOST_AGENT_LIFECYCLE.skillDetached &&
        typeof data.skillName === 'string' &&
        typeof data.throughMessageSeq === 'number' &&
        Number.isSafeInteger(data.throughMessageSeq) &&
        data.throughMessageSeq >= 0
      ) {
        detachedSkills.push({
          skillName: data.skillName,
          throughMessageSeq: data.throughMessageSeq,
        });
      }
      if (
        sessionId.startsWith('pbl-role-') &&
        event.type === 'pbl_opening_paused' &&
        typeof data.inputSeq === 'number'
      )
        pausedOpeningSeq = data.inputSeq;
      if (sessionId.startsWith('pbl-role-') && event.type === 'pbl_opening_resumed') {
        const opening = messages.at(-1);
        if (opening?.pblOpening) {
          opening.pblResumingOpening = true;
          if (data.reconnected === true) opening.pblReconnectedOpening = true;
        }
        pausedOpeningSeq = undefined;
      }
      if (event.type !== HOST_AGENT_LIFECYCLE.userMessage) continue;
      const previous = messages.at(-1);
      if (previous?.pblOpening && previous.seq === pausedOpeningSeq) {
        // The queued opening may never have reached a worker. Keep its durable event/history,
        // but do not deliver it ahead of the question that supplanted it.
        messages.pop();
        if (openingMessageSeq === previous.seq) openingMessageSeq = event.id;
      }
      // A text-only opener can live solely in session metadata. In that case
      // the first durable user message, posted after a run, is a fresh follow-up.
      if (!priorRunSeen && messages.length === 0) openingMessageSeq = event.id;
      messages.push({
        seq: event.id,
        ts: event.ts,
        text: String(data.text ?? ''),
        ...(sessionId.startsWith('pbl-role-') && data.pblOpening === true
          ? { pblOpening: true }
          : {}),
        ...(sessionId.startsWith('pbl-role-') && typeof data.pblRepairEvaluationId === 'string'
          ? { pblRepairEvaluationId: data.pblRepairEvaluationId }
          : {}),
        ...(sessionId.startsWith('pbl-role-') && typeof data.pblUiLocale === 'string'
          ? { pblUiLocale: data.pblUiLocale }
          : {}),
        delivery: String(data.delivery ?? ''),
        materials: Array.isArray(data.materials) ? data.materials : [],
        ...(Array.isArray(data.elementRefs) ? { elementRefs: data.elementRefs } : {}),
        ...(Array.isArray(data.courseRefs) ? { courseRefs: data.courseRefs } : {}),
        ...(typeof data.locale === 'string' && data.locale ? { locale: data.locale } : {}),
      });
    }
    if (events.length < 500)
      return {
        messages,
        detachedSkills,
        ...(openingMessageSeq !== undefined ? { openingMessageSeq } : {}),
        ...(lastRunBoundary?.type === HOST_AGENT_LIFECYCLE.sessionInterrupted &&
        lastRunBoundary.reason !== undefined
          ? { lastInterruptedReason: lastRunBoundary.reason }
          : {}),
      };
    cursor = events[events.length - 1]!.id;
  }
}
