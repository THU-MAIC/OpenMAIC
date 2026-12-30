import type { EditorView } from 'prosemirror-view';
import { isList } from '../utils';

interface ListStyleEntry {
  key: string;
  value: string;
}

const LIST_WRAPPER_TOLERANCE = 3;

export function setListStyle(
  view: EditorView,
  style: ListStyleEntry | readonly ListStyleEntry[],
): void {
  const { state } = view;
  const { schema, selection } = state;
  const tr = state.tr.setSelection(selection);
  const entries = Array.isArray(style) ? style : [style];
  const { from, to } = selection;

  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (
      isList(node, schema) &&
      from - LIST_WRAPPER_TOLERANCE <= pos &&
      to + LIST_WRAPPER_TOLERANCE >= pos + node.nodeSize
    ) {
      for (const entry of entries) {
        tr.setNodeAttribute(pos, entry.key, entry.value);
      }
    }
    return false;
  });

  view.dispatch(tr);
}
