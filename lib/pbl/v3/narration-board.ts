import type { LearningBoardDisplay, LearningConversationEntry } from './conversation';
import type { NarrationStep } from './narration';

export function writeSeq(part: LearningConversationEntry['parts'][number]) {
  if (part.kind !== 'tool' || part.action !== 'board' || part.status !== 'succeeded') return;
  const display = part.display as Partial<LearningBoardDisplay> | undefined;
  if (
    display &&
    typeof display.seq === 'number' &&
    display.op !== 'point' &&
    display.op !== 'read' &&
    display.op !== 'open' &&
    display.op !== 'close'
  )
    return display.seq;
}

/** Sequence numbers belong to this stage only. A duplicate receipt never rewinds the board. */
export function presentedBoardSeq(steps: readonly NarrationStep[], head: number) {
  let seq: number | undefined;
  for (let index = 0; index <= head; index++) {
    const step = steps[index];
    const committed = step?.kind === 'board' ? writeSeq(step.tool) : undefined;
    if (committed !== undefined) seq = Math.max(seq ?? -1, committed);
  }
  return seq;
}

export function precedingBoardSeq(
  conversation: readonly LearningConversationEntry[],
  replyId: string,
) {
  let seq: number | undefined;
  for (const entry of conversation) {
    if (entry.id === replyId) break;
    if (entry.boundary) {
      seq = undefined;
      continue;
    }
    for (const part of entry.parts) {
      const committed = writeSeq(part);
      if (committed !== undefined) seq = Math.max(seq ?? -1, committed);
    }
  }
  return seq;
}
