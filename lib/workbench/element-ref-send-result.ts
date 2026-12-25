import { useElementRefsStore } from '@/lib/store/element-refs';
import type { ElementRef } from '@/lib/workbench/element-refs';

/**
 * Finalize a sent message without losing a retryable ref draft: a new
 * conversation about no course has no place for the refs, which then stay.
 */
export function settleSentElementRefs({
  sessionId,
  sent,
  elementRefsAccepted,
  warnUnsupported,
}: {
  sessionId: string;
  sent: readonly ElementRef[];
  elementRefsAccepted: boolean;
  warnUnsupported: () => void;
}): void {
  if (sent.length === 0) return;
  if (!elementRefsAccepted) {
    warnUnsupported();
    return;
  }
  useElementRefsStore.getState().removeSent(sessionId, sent);
}
