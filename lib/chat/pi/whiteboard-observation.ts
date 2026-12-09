/**
 * The whiteboard sequence a Native Child last saw: the board state appended to its latest model
 * request, a `wb_read` result, or one of its own commits.
 *
 * Mutation tools append against this sequence instead of asking the model to copy it. Several
 * tool calls in one model reply are written before the model sees any of their results, so the
 * model cannot supply the sequence that an earlier sibling will produce. Chaining only over the
 * Child's own commits keeps the optimistic check against every other writer: a write that lands
 * after the observed sequence by anyone else turns the next mutation into `STALE_STATE`.
 */
export interface NativeWhiteboardObservation {
  /** `undefined` until a board state has been observed; `null` means no board exists yet. */
  lastSeq(): number | null | undefined;
  observe(lastSeq: number | null): void;
}

export function createNativeWhiteboardObservation(): NativeWhiteboardObservation {
  let observed: number | null | undefined;
  return {
    lastSeq: () => observed,
    observe: (lastSeq) => {
      observed = lastSeq;
    },
  };
}
