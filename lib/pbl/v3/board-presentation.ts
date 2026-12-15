import type { PPTElement, Whiteboard } from '@openmaic/dsl';
import type { LearningView } from './types';

type Board = NonNullable<LearningView['explainBoard']>;
export type BoardFrame = Pick<Board, 'whiteboard' | 'lastSeq' | 'pages'>;
export const BOARD_HISTORY_PAGES = 24;
export type BoardWrite = { seq: number } & (
  | { put: PPTElement }
  | { currentElement: string }
  | { remove: string }
  | { clear: Omit<NonNullable<Board['pages']>[number], 'whiteboard'> }
  | { import: Whiteboard; clear?: Omit<NonNullable<Board['pages']>[number], 'whiteboard'> }
);

export interface BoardDelivery {
  sessionId: string;
  /** Optional forward data for writes whose receipts are in the current reply. */
  writes: BoardWrite[];
}

/** Advance only from a known frame and only over contiguous writes. The canonical
 * board can always serve its own version without replaying the reply. */
export function presentBoard(
  board: Board,
  base: BoardFrame | undefined,
  seq: number | null,
): BoardFrame | undefined {
  if (seq === board.lastSeq) return board;
  if (!base || (seq ?? -1) < (base.lastSeq ?? -1)) return;
  if (seq === base.lastSeq) return base;
  if (seq === null) return;
  let { whiteboard, pages, lastSeq } = base;
  for (const write of board.delivery?.writes ?? []) {
    if (write.seq <= (lastSeq ?? -1)) continue;
    if (write.seq !== (lastSeq ?? -1) + 1 || write.seq > seq) return;
    if ('clear' in write && write.clear && whiteboard?.elements.length)
      pages = [...(pages ?? []), { ...write.clear, whiteboard }].slice(-BOARD_HISTORY_PAGES);
    if ('import' in write) whiteboard = write.import;
    else if ('put' in write || 'currentElement' in write) {
      const item =
        'put' in write
          ? write.put
          : board.whiteboard?.elements.find((el) => el.id === write.currentElement);
      if (!item) return;
      const template = whiteboard ?? board.whiteboard;
      if (!template) return;
      const elements = [...(whiteboard?.elements ?? [])];
      const index = elements.findIndex((el) => el.id === item.id);
      if (index < 0) elements.push(item);
      else elements[index] = item;
      whiteboard = { ...template, elements };
    } else {
      if (!whiteboard) return;
      if ('clear' in write) {
        whiteboard = { ...whiteboard, elements: [] };
      } else
        whiteboard = {
          ...whiteboard,
          elements: whiteboard.elements.filter((item) => item.id !== write.remove),
        };
    }
    lastSeq = write.seq;
    if (lastSeq === seq) return { whiteboard, lastSeq, pages };
  }
}
