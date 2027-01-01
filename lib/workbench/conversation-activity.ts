import { useWorkbenchStore } from '@/lib/workbench/session-store';

/**
 * Whether the open conversation still has something coming that a hidden page
 * must see arrive. People start a course and go to another tab: a question the
 * agent asks meanwhile may confirm its recommended option once they are back
 * only if it came in live (`question-auto-confirm.ts`), so the stream of a
 * conversation at work stays open. One at rest changes only through a message,
 * and is caught up with when its page is shown again.
 */

/** Messages on their way, and the newest event a delivered one was answered with. */
const sends = new Map<string, { pending: number; seq: number }>();

/** Count a message as work of its conversation until its event has come in. */
export async function whileSending<Receipt extends { readonly seq: number }>(
  sessionId: string,
  delivery: Promise<Receipt>,
): Promise<Receipt> {
  const entry = sends.get(sessionId) ?? { pending: 0, seq: 0 };
  sends.set(sessionId, entry);
  entry.pending += 1;
  try {
    const receipt = await delivery;
    entry.seq = Math.max(entry.seq, receipt.seq);
    return receipt;
  } finally {
    entry.pending -= 1;
  }
}

export function isConversationAtWork(sessionId: string): boolean {
  const state = useWorkbenchStore.getState();
  if (state.sessionId !== sessionId) return false;
  const sent = sends.get(sessionId);
  return (
    state.replaying ||
    state.status === 'connecting' ||
    state.status === 'queued' ||
    state.status === 'running' ||
    state.generationOpen ||
    state.waitingKey !== null ||
    state.waitingArmed ||
    (sent !== undefined && (sent.pending > 0 || sent.seq > state.lastEventId))
  );
}
