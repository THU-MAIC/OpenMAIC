import type { Mark, Node, NodeType } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';

export function replaceText(view: EditorView, text: string): void {
  const { state } = view;
  const { schema, doc } = state;

  let inheritedMarks: readonly Mark[] = [];
  let blockType: NodeType = schema.nodes.paragraph;

  if (doc.content.size > 2) {
    const $start = doc.resolve(1);
    inheritedMarks = $start.marks();
    blockType = $start.parent.type;
  }

  const blocks: Node[] = text.split('\n').map((line) => {
    if (line.trim() === '') return blockType.create();
    return blockType.create(null, schema.text(line, inheritedMarks));
  });

  view.dispatch(state.tr.replaceWith(0, doc.content.size, blocks));
}
