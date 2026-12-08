import type { PPTElement } from '@openmaic/dsl';
import type { LearningView } from './types';

type ExplainBoard = NonNullable<LearningView['explainBoard']>;

/** A change's predecessor. Clears refer to pages already present in the learning view. */
export type BoardChange =
  | { seq: number; added: string }
  | { seq: number; previous: PPTElement; index: number }
  | { seq: number; clearedPage: string };

export interface BoardTimeline {
  sessionId: string;
  /** Earliest board recoverable from this tail. Null precedes the first write. */
  fromSeq: number | null;
  changes: BoardChange[];
}

/** Restore the canvas and pager together. Outside the supplied window a live consumer
 * can retain its previous picture until it reaches a recoverable version. */
export function explainBoardAtSeq(
  board: ExplainBoard,
  seq: number | null,
): ExplainBoard | undefined {
  if (seq === board.lastSeq) return board;
  const target = seq ?? -1;
  const timeline = board.timeline;
  if (!timeline || target < (timeline.fromSeq ?? -1) || target > (board.lastSeq ?? -1))
    return undefined;

  let whiteboard = board.whiteboard;
  let pages = board.pages;
  for (let i = timeline.changes.length - 1; i >= 0; i--) {
    const change = timeline.changes[i]!;
    if (change.seq <= target) break;
    if ('clearedPage' in change) {
      const page = pages?.at(-1);
      if (!pages || page?.id !== change.clearedPage) return undefined;
      whiteboard = page.whiteboard;
      pages = pages.slice(0, -1);
    } else {
      if (!whiteboard) return undefined;
      if ('added' in change) {
        whiteboard = {
          ...whiteboard,
          elements: whiteboard.elements.filter((item) => item.id !== change.added),
        };
      } else {
        const elements = whiteboard.elements.filter((item) => item.id !== change.previous.id);
        elements.splice(change.index, 0, change.previous);
        whiteboard = { ...whiteboard, elements };
      }
    }
  }
  return { whiteboard: seq === null ? null : whiteboard, lastSeq: seq, pages };
}
