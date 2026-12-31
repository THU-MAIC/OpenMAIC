import { toggleMark } from 'prosemirror-commands';
import { Fragment, type Mark, type MarkType, type Node } from 'prosemirror-model';
import type { Command, Transaction } from 'prosemirror-state';
import { isInlineContainer } from '../inlineContainerMarks';

function pushMarkToLeaves(node: Node, markType: MarkType, inherited?: Mark): Node {
  const activeMark = markType.isInSet(node.marks) ?? inherited;
  if (node.isLeaf) {
    return activeMark ? node.mark(activeMark.addToSet(node.marks)) : node;
  }

  const nextChildren: Node[] = [];
  node.forEach((child) => {
    nextChildren.push(pushMarkToLeaves(child, markType, activeMark));
  });

  const nextMarks = isInlineContainer(node) ? markType.removeFromSet(node.marks) : node.marks;
  return node.copy(Fragment.fromArray(nextChildren)).mark(nextMarks);
}

/**
 * Push a wrapper-level mark down onto leaf descendants inside any overlapping
 * inline container so partial-range toggles can remove or change it cleanly.
 */
export function materializeInlineMark(tr: Transaction, markType: MarkType): void {
  const { selection, storedMarks } = tr;
  const { from, to } = selection;

  tr.doc.descendants((node, pos) => {
    if (
      isInlineContainer(node) &&
      markType.isInSet(node.marks) &&
      from < pos + node.nodeSize &&
      to > pos
    ) {
      tr.replaceWith(pos, pos + node.nodeSize, pushMarkToLeaves(node, markType));
      return false;
    }
    return undefined;
  });

  if (tr.docChanged) {
    tr.setSelection(selection.getBookmark().resolve(tr.doc));
    tr.setStoredMarks(storedMarks);
  }
}

export function toggleInlineMark(markType: MarkType, attrs?: Record<string, unknown>): Command {
  return (state, dispatch) => {
    const tr = state.tr;
    materializeInlineMark(tr, markType);
    const preparedState = tr.docChanged ? state.apply(tr) : state;

    return toggleMark(markType, attrs)(
      preparedState,
      dispatch &&
        ((toggleTr) => {
          if (!tr.docChanged) {
            dispatch(toggleTr);
            return;
          }
          for (const step of toggleTr.steps) {
            tr.step(step);
          }
          tr.setSelection(toggleTr.selection.getBookmark().resolve(tr.doc));
          tr.setStoredMarks(toggleTr.storedMarks);
          dispatch(tr.scrollIntoView());
        }),
    );
  };
}
