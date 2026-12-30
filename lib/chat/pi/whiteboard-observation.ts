import type { TextMeasurements } from './whiteboard-text-bounds';

/**
 * The whiteboard sequence a Native Child's pending tool calls are based on.
 *
 * Mutation tools append against this sequence instead of asking the model to copy it. Several
 * tool calls in one model reply are written before the model sees any of their results, so the
 * model cannot supply the sequence that an earlier sibling will produce. Within one reply the
 * sequence advances only over the Child's own commits; a newer board that a tool result reports
 * (for example `wb_read`) becomes the basis only when the next model request starts, because the
 * calls already planned in this reply were not written against it. Any other write after the
 * basis turns the next mutation into `STALE_STATE`.
 */
export interface NativeWhiteboardObservation {
  /** Overflow measured in the current preview, keyed by immutable text ID. */
  readonly textBounds?: TextMeasurements;
  /** The basis for a mutation now; `undefined` until a board state has been seen. */
  lastSeq(): number | null | undefined;
  /**
   * A model request starts. Pass the sequence of the board state appended to it, or `undefined`
   * when that read failed; then the latest state reported by the previous reply's results applies.
   */
  startRequest(tailLastSeq: number | null | undefined, textBounds?: TextMeasurements): void;
  /** A tool result shows the model this board state; it applies from the next request. */
  report(lastSeq: number | null): void;
  /** This Child committed `lastSeq`; later calls in the same reply build on it. */
  commit(lastSeq: number): void;
}

export function createNativeWhiteboardObservation(): NativeWhiteboardObservation {
  let basis: number | null | undefined;
  let reported: { lastSeq: number | null } | undefined;
  let measuredTextBounds: TextMeasurements | undefined;
  return {
    lastSeq: () => basis,
    get textBounds() {
      return measuredTextBounds;
    },
    startRequest: (tailLastSeq, textBounds) => {
      measuredTextBounds = textBounds;
      if (tailLastSeq !== undefined) basis = tailLastSeq;
      else if (reported) basis = reported.lastSeq;
      reported = undefined;
    },
    report: (lastSeq) => {
      reported = { lastSeq };
    },
    commit: (lastSeq) => {
      basis = lastSeq;
      reported = { lastSeq };
    },
  };
}
