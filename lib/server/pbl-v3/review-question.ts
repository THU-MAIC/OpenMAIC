import 'server-only';

/**
 * Reading side of the earlier teaching protocol, in which a tutor's reply was registered through
 * a tool and published as a handoff event. Nothing writes these any more: a reply is now the
 * assistant's own text. Conversations and reports recorded before that change are still read
 * here, so a learner returning to old work sees what their tutor actually said.
 */
export const LEARNER_HANDOFF_EVENT = 'pbl_learner_handoff';
/** The host settled a recovered reply against its earlier spoken question. */
export const RETAINED_REVIEW = 'pblRetainedReview';
/** Original speech frame kept by a recovered review, independent of the registering attempt. */
export const REVIEW_SOURCE_AT = 'pblReviewSourceAt';

const HANDOFF_TOOLS = ['request_skill_review', 'respond_to_learner', 'request_learner_help'];

/** A committed full response is the sole prose delivery for its input; tool cards stay visible. */
type ReviewReceipt = { text: string; canonical: boolean; spokenAt?: number };

function reviewReceipt(event: { type: string; data: unknown }): ReviewReceipt | null {
  if (!event.data || typeof event.data !== 'object') return null;
  if (event.type === LEARNER_HANDOFF_EVENT) {
    const data = event.data as { question?: unknown; canonical?: unknown; spokenAt?: unknown };
    return typeof data.question === 'string' && data.question.trim()
      ? {
          text: data.question,
          canonical: data.canonical === true,
          spokenAt: typeof data.spokenAt === 'number' ? data.spokenAt : undefined,
        }
      : null;
  }
  if (event.type !== 'tool_execution_end') return null;
  const data = event.data as {
    toolName?: string;
    isError?: boolean;
    result?: { content?: { type: string; text?: string }[] };
  };
  if (!HANDOFF_TOOLS.includes(data.toolName ?? '') || data.isError) return null;
  for (const block of data.result?.content ?? []) {
    if (block.type !== 'text' || !block.text) continue;
    try {
      const receipt = JSON.parse(block.text);
      if (
        receipt.canonical === true &&
        typeof receipt.response === 'string' &&
        receipt.response.trim()
      )
        return { text: receipt.response, canonical: true };
      if (data.toolName === 'respond_to_learner' && typeof receipt.response === 'string')
        return {
          text: receipt.response,
          canonical: false,
          spokenAt: typeof receipt.spokenAt === 'number' ? receipt.spokenAt : undefined,
        };
      if (typeof receipt.question === 'string')
        return {
          text: receipt.question,
          canonical: false,
          spokenAt: typeof receipt.spokenAt === 'number' ? receipt.spokenAt : undefined,
        };
    } catch {
      /* Malformed or unrelated output is not a teaching response. */
    }
  }
  return null;
}
/** Prefer the ordered SDK display event; the atomic handoff survives a crash before it arrives. */
export function reviewQuestions(
  events: readonly { id: number; attempt?: number; type: string; data: unknown }[],
) {
  const questions = new Map<number, ReviewReceipt>();
  const displayed = new Set<string>();
  const atomic = new Map<number, string>();
  for (const event of events) {
    const receipt = reviewReceipt(event);
    if (!receipt) continue;
    questions.set(event.id, receipt);
    const id = (event.data as { toolCallId?: unknown }).toolCallId;
    if (typeof id !== 'string') continue;
    const call = `${event.attempt ?? ''}:${id}`;
    if (event.type === 'tool_execution_end') displayed.add(call);
    else atomic.set(event.id, call);
  }
  for (const [event, call] of atomic) if (displayed.has(call)) questions.delete(event);
  return questions;
}
