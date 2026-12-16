import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import type { FoldedWhiteboardRuntimeState } from '@/lib/whiteboard/runtime/types';
import { canonicalJson } from '@/lib/whiteboard/runtime/validate';

// Only a standalone clear or a batch of distinct, present delete targets qualifies.
// Preserve element order, geometry, labels and style. Recreating an element changes its ID.
function deletion(
  calls: ToolCall[],
  board: NonNullable<FoldedWhiteboardRuntimeState['whiteboard']>,
) {
  const elements = board.elements;
  if (
    !calls.length ||
    !elements.length ||
    calls.some(({ arguments: args }) => !args || typeof args !== 'object' || Array.isArray(args))
  )
    return;
  if (
    calls.length === 1 &&
    calls[0].name === 'wb_clear' &&
    Object.keys(calls[0].arguments).length === 0
  ) {
    return { targets: elements.map((e) => e.id), indices: 'all', writes: 1 };
  }
  if (!calls.every((call) => call.name === 'wb_delete')) return;
  const positions = new Map(elements.map((e, i) => [e.id, i]));
  const targets = new Set<string>();
  for (const { arguments: args } of calls) {
    const id = args.elementId;
    if (
      typeof id !== 'string' ||
      Object.keys(args).length !== 1 ||
      !positions.has(id) ||
      targets.has(id)
    ) {
      return;
    }
    targets.add(id);
  }
  return {
    targets: [...targets],
    indices: [...targets].map((id) => positions.get(id)),
    writes: targets.size,
  };
}

/** One Native child only. Check the same snapshot the teacher planned against. */
export function createRedrawGuard() {
  let snapshot: FoldedWhiteboardRuntimeState | undefined;
  let pending: ReturnType<typeof deletion>;
  let previous: string | undefined;
  let completed = 0;
  function reset() {
    previous = undefined;
    completed = 0;
  }
  return {
    // Compare the fresh read with the sequence reached by this child's own commits.
    observe(next: FoldedWhiteboardRuntimeState | undefined, expected: number | null | undefined) {
      if (!next || next.lastSeq !== expected || next.sessionId !== snapshot?.sessionId) reset();
      else if (pending) {
        const remaining = new Set(next.whiteboard?.elements.map((e) => e.id));
        if (
          snapshot?.lastSeq != null &&
          next.lastSeq === snapshot.lastSeq + pending.writes &&
          pending.targets.every((id) => !remaining.has(id))
        ) {
          completed++;
        } else reset();
      }
      pending = undefined;
      snapshot = next;
    },
    shouldStop(message: Pick<AssistantMessage, 'content'>) {
      const board = snapshot?.whiteboard;
      if (!board) return false;
      const calls = message.content.filter((part) => part.type === 'toolCall');
      if (calls.every((call) => call.name.startsWith('wb_draw_') || call.name === 'wb_read'))
        return false;
      pending = deletion(calls, board);
      if (!pending) {
        reset();
        return false;
      }
      const key = canonicalJson([
        board.id,
        board.elements.map(({ id: _, ...element }) => element),
        pending.indices,
      ]);
      if (key !== previous) completed = 0;
      previous = key;
      // Preserve the restored drawing before a fourth identical removal.
      return completed >= 3;
    },
  };
}
