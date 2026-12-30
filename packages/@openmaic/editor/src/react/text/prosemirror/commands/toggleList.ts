import type { Node, NodeType, ResolvedPos } from 'prosemirror-model';
import { liftListItem, wrapInList } from 'prosemirror-schema-list';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { findParentNode, isList } from '../utils';

interface ListTextStyleAttrs {
  color?: string;
  fontsize?: string;
}

function findTextblockBoundary($pos: ResolvedPos, toEnd: boolean): number {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).isTextblock) {
      return toEnd ? $pos.end(depth) : $pos.start(depth);
    }
  }
  return $pos.pos;
}

export function toggleList(
  listType: NodeType,
  itemType: NodeType,
  listStyleType: string,
  textStyleAttrs: ListTextStyleAttrs = {},
) {
  return (state: EditorState, dispatch: (tr: Transaction) => void) => {
    let workingState = state;
    let workingDispatch = dispatch;
    const savedSelection = state.selection;

    // Expand selections rooted inside inline containers to their enclosing
    // textblock boundaries so ProseMirror list commands can compute blockRange,
    // then map the user's original selection back through the edit.
    if (!savedSelection.$from.parent.isTextblock || !savedSelection.$to.parent.isTextblock) {
      const from = findTextblockBoundary(savedSelection.$from, false);
      const to = findTextblockBoundary(savedSelection.$to, true);
      if (from !== savedSelection.from || to !== savedSelection.to) {
        workingState = state.apply(
          state.tr.setSelection(TextSelection.create(state.doc, from, to)),
        );
        if (dispatch) {
          workingDispatch = (tr) => {
            dispatch(tr.setSelection(savedSelection.map(tr.doc, tr.mapping)));
          };
        }
      }
    }

    const { schema, selection } = workingState;
    const blockRange = selection.$from.blockRange(selection.$to);
    if (!blockRange) return false;

    const enclosingList = findParentNode((node: Node) => isList(node, schema))(selection);
    if (blockRange.depth >= 1 && enclosingList && blockRange.depth - enclosingList.depth <= 1) {
      if (enclosingList.node.type === listType && !listStyleType) {
        return liftListItem(itemType)(workingState, workingDispatch);
      }

      if (isList(enclosingList.node, schema) && listType.validContent(enclosingList.node.content)) {
        const nextAttrs: Record<string, unknown> = {
          ...enclosingList.node.attrs,
          ...textStyleAttrs,
        };
        if (listStyleType) nextAttrs.listStyleType = listStyleType;

        const tr = workingState.tr.setNodeMarkup(enclosingList.pos, listType, nextAttrs);
        if (workingDispatch) workingDispatch(tr);
        return false;
      }
    }

    const listAttrs: Record<string, unknown> = { ...textStyleAttrs };
    if (listStyleType) listAttrs.listStyleType = listStyleType;
    return wrapInList(listType, listAttrs)(workingState, workingDispatch);
  };
}
