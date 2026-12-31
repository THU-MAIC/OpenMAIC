import type { AgentSessionUserMessage, PersistedAgentSessionEvent } from '@openmaic/storage';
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

export interface AgentMessageLog {
  messages: AgentUserMessageWithElementRefs[];
  detachedSkills: DetachedSessionSkill[];
  openingMessageSeq?: number;
  /** Set by the first committed document change of this course task. */
  courseWrite?: boolean;
  /**
   * Reason of the interruption the log ENDS on, when the last run-boundary
   * event is a `session_interrupted`. A run that crashed leaves no event, so
   * its own `session_start` / `session_resumed` is the last boundary and this
   * stays absent — an older clean handoff is never mistaken for this one.
   */
  lastInterruptedReason?: string;
}

const EVENT_PAGE_SIZE = 500;

/**
 * Reads a session's message log and keeps its place, so a caller that checks
 * for new messages again and again reads only the events appended since.
 *
 * The cursor is safe because the store assigns an event's seq under the session
 * row lock: once a seq is visible, no smaller one can appear later. Each event
 * is folded and stepped over together, so a page read that fails leaves the
 * reader where it was and the next `refresh` continues from there.
 */
export class AgentMessageLogReader {
  private cursor = 0;
  private courseWrite = false;
  private readonly teaching: boolean;
  // Entries are replaced, never edited in place: a later event must not change
  // a message an earlier `refresh` already handed out.
  private readonly messages: AgentUserMessageWithElementRefs[] = [];
  private readonly detachedSkills: DetachedSessionSkill[] = [];
  // A stopped opening remains retryable until the learner chooses a different input.
  private pausedOpeningSeq: number | undefined;
  private priorRunSeen = false;
  private openingMessageSeq: number | undefined;
  // The last run-boundary event, with its reason. A resume reads this to tell
  // a clean step-boundary handoff from a crash: a crash leaves NO event at all,
  // so its own run's `session_start` / `session_resumed` is the last boundary.
  // Only an interruption that actually ENDS the log is evidence of a clean
  // handoff — an older one belongs to a run that already resumed and ended.
  private lastRunBoundary: { type: string; reason?: string } | undefined;

  constructor(
    private readonly store: Pick<PgAgentSessionStore, 'readEventsAfter' | 'listUserMessages'>,
    private readonly sessionId: string,
  ) {
    this.teaching = sessionId.startsWith('pbl-role-');
  }

  /** Read to the end of the log and return everything read so far. */
  async refresh(): Promise<AgentMessageLog> {
    // Lightweight runner fakes and compatibility implementations may expose only
    // the old projection. Production PgAgentSessionStore always takes the event path.
    if (typeof this.store.readEventsAfter !== 'function') {
      return { messages: await this.store.listUserMessages(this.sessionId), detachedSkills: [] };
    }
    for (;;) {
      const events = await this.store.readEventsAfter(this.sessionId, this.cursor, EVENT_PAGE_SIZE);
      for (const event of events) {
        // Already folded, when two refreshes overlapped on the same page.
        if (event.id <= this.cursor) continue;
        this.apply(event);
        this.cursor = event.id;
      }
      if (events.length < EVENT_PAGE_SIZE) return this.snapshot();
    }
  }

  private snapshot(): AgentMessageLog {
    return {
      messages: [...this.messages],
      ...(this.courseWrite ? { courseWrite: true } : {}),
      detachedSkills: [...this.detachedSkills],
      ...(this.openingMessageSeq !== undefined
        ? { openingMessageSeq: this.openingMessageSeq }
        : {}),
      ...(this.lastRunBoundary?.type === HOST_AGENT_LIFECYCLE.sessionInterrupted &&
      this.lastRunBoundary.reason !== undefined
        ? { lastInterruptedReason: this.lastRunBoundary.reason }
        : {}),
    };
  }

  private apply(event: PersistedAgentSessionEvent): void {
    if (event.type === 'course_write') this.courseWrite = true;
    if (
      event.type === HOST_AGENT_LIFECYCLE.sessionStart ||
      event.type === HOST_AGENT_LIFECYCLE.sessionResumed ||
      event.type === HOST_AGENT_LIFECYCLE.sessionEnd ||
      event.type === HOST_AGENT_LIFECYCLE.sessionInterrupted
    ) {
      this.priorRunSeen = true;
      const boundaryData =
        event.data && typeof event.data === 'object' && !Array.isArray(event.data)
          ? (event.data as Record<string, unknown>)
          : {};
      this.lastRunBoundary = {
        type: event.type,
        ...(typeof boundaryData.reason === 'string' ? { reason: boundaryData.reason } : {}),
      };
    }
    const data =
      event.data && typeof event.data === 'object' && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : {};
    if (this.teaching && event.type === 'pbl_turn_retried') {
      const last = this.messages.at(-1);
      if (last) {
        const input = { ...last };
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
        this.messages[this.messages.length - 1] = input;
      }
    }
    if (
      event.type === HOST_AGENT_LIFECYCLE.skillDetached &&
      typeof data.skillName === 'string' &&
      typeof data.throughMessageSeq === 'number' &&
      Number.isSafeInteger(data.throughMessageSeq) &&
      data.throughMessageSeq >= 0
    ) {
      this.detachedSkills.push({
        skillName: data.skillName,
        throughMessageSeq: data.throughMessageSeq,
      });
    }
    if (this.teaching && event.type === 'pbl_opening_paused' && typeof data.inputSeq === 'number')
      this.pausedOpeningSeq = data.inputSeq;
    if (this.teaching && event.type === 'pbl_opening_resumed') {
      const opening = this.messages.at(-1);
      if (opening?.pblOpening)
        this.messages[this.messages.length - 1] = {
          ...opening,
          pblResumingOpening: true,
          ...(data.reconnected === true ? { pblReconnectedOpening: true } : {}),
        };
      this.pausedOpeningSeq = undefined;
    }
    if (event.type !== HOST_AGENT_LIFECYCLE.userMessage) return;
    const previous = this.messages.at(-1);
    if (previous?.pblOpening && previous.seq === this.pausedOpeningSeq) {
      // The queued opening may never have reached a worker. Keep its durable event/history,
      // but do not deliver it ahead of the question that supplanted it.
      this.messages.pop();
      if (this.openingMessageSeq === previous.seq) this.openingMessageSeq = event.id;
    }
    // A text-only opener can live solely in session metadata. In that case
    // the first durable user message, posted after a run, is a fresh follow-up.
    if (!this.priorRunSeen && this.messages.length === 0) this.openingMessageSeq = event.id;
    this.messages.push({
      seq: event.id,
      ts: event.ts,
      text: String(data.text ?? ''),
      ...(this.teaching && data.pblOpening === true ? { pblOpening: true } : {}),
      ...(this.teaching && typeof data.pblRepairEvaluationId === 'string'
        ? { pblRepairEvaluationId: data.pblRepairEvaluationId }
        : {}),
      ...(this.teaching && typeof data.pblUiLocale === 'string'
        ? { pblUiLocale: data.pblUiLocale }
        : {}),
      delivery: String(data.delivery ?? ''),
      materials: Array.isArray(data.materials) ? data.materials : [],
      ...(Array.isArray(data.elementRefs) ? { elementRefs: data.elementRefs } : {}),
      ...(Array.isArray(data.courseRefs) ? { courseRefs: data.courseRefs } : {}),
      ...(typeof data.locale === 'string' && data.locale ? { locale: data.locale } : {}),
    });
  }
}

/** Read recovery receipts with their message boundary, including after a restart. */
export async function readAgentMessageLog(
  store: Pick<PgAgentSessionStore, 'readEventsAfter' | 'listUserMessages'>,
  sessionId: string,
): Promise<AgentMessageLog> {
  return new AgentMessageLogReader(store, sessionId).refresh();
}
