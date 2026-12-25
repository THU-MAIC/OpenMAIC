import { useMemo, useState } from 'react';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import type { NarrationStep } from '@/lib/pbl/v3/narration';
import { precedingBoardSeq, presentedBoardSeq } from '@/lib/pbl/v3/narration-board';

type BoardCursor = { turn: string; seq?: number };

/** Track the frame this reader reached in the current stage. The saved board may
 * already include actions from the unread end of an interrupted reply. */
export function usePresentedBoard({
  enabled,
  stage,
  turn,
  conversation,
  entryId,
  steps,
  head,
  reading,
  freeze,
}: {
  enabled: boolean;
  stage: string;
  turn?: string;
  conversation: readonly LearningConversationEntry[];
  entryId?: string;
  steps: readonly NarrationStep[];
  head: number;
  reading: boolean;
  freeze: boolean;
}): BoardCursor | undefined {
  const [shown, setShown] = useState<{
    stage: string;
    cursor: BoardCursor;
    reading: boolean;
    skipped: boolean;
  }>();
  const previous = shown?.stage === stage ? shown : undefined;
  const priorSeq = useMemo(
    () => (enabled && entryId ? precedingBoardSeq(conversation, entryId) : undefined),
    [enabled, conversation, entryId],
  );
  const write = useMemo(
    () => (enabled ? presentedBoardSeq(steps, head) : undefined),
    [enabled, steps, head],
  );
  // A fresh question can arrive with the old turn's final snapshot. Keep its last
  // displayed version until a new board cue explicitly presents the saved work.
  const replaced = !!previous?.reading && previous.cursor.turn !== turn;
  const step = steps[head];
  const openSaved =
    step?.kind === 'board' && step.tool.name === 'wb_open' && step.tool.status === 'succeeded';
  const skipped = (replaced || !!previous?.skipped) && write === undefined && !openSaved;
  let cursor: BoardCursor | undefined;
  if (enabled && turn && reading) {
    const seq = Math.max(previous?.cursor.seq ?? -1, write ?? -1, skipped ? -1 : (priorSeq ?? -1));
    cursor = { turn, seq: seq >= 0 ? seq : undefined };
  } else if (enabled && (freeze || skipped)) {
    cursor = previous?.cursor;
  }
  const hasUnread = reading || (freeze && !!previous?.reading);
  if (cursor) {
    if (
      !previous ||
      previous.cursor.turn !== cursor.turn ||
      previous.cursor.seq !== cursor.seq ||
      previous.reading !== hasUnread ||
      previous.skipped !== skipped
    )
      setShown({ stage, cursor, reading: hasUnread, skipped });
  } else if (shown) {
    setShown(undefined);
  }
  return cursor;
}
