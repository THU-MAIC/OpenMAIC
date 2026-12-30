import type { Node, NodeType, Schema } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

interface AlignmentUpdate {
  pos: number;
  node: Node;
  nodeType: NodeType;
}

export function setTextAlign(tr: Transaction, schema: Schema, alignment: string): Transaction {
  const { selection, doc } = tr;
  if (!selection || !doc) return tr;

  const targetAlign = alignment || '';
  const alignableTypes = new Set<NodeType>([
    schema.nodes.blockquote,
    schema.nodes.list_item,
    schema.nodes.paragraph,
  ]);

  const updates: AlignmentUpdate[] = [];
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (alignableTypes.has(node.type) && (node.attrs.align || '') !== targetAlign) {
      updates.push({ pos, node, nodeType: node.type });
    }
    return true;
  });

  let nextTr = tr;
  for (const { pos, node, nodeType } of updates) {
    const nextAttrs = { ...node.attrs, align: targetAlign || null };
    nextTr = nextTr.setNodeMarkup(pos, nodeType, nextAttrs, node.marks);
  }
  return nextTr;
}

export function alignmentCommand(view: EditorView, alignment: string): void {
  const { state } = view;
  const tr = setTextAlign(state.tr.setSelection(state.selection), state.schema, alignment);
  view.dispatch(tr);
}
