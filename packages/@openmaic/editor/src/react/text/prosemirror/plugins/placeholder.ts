import type { Node } from 'prosemirror-model';
import { Plugin } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

function isEmptyParagraphNode(node: Node): boolean {
  return node.type.name === 'paragraph' && node.nodeSize === 2;
}

export function placeholderPlugin(placeholder: string): Plugin {
  return new Plugin({
    props: {
      decorations(state) {
        const { $from } = state.selection;
        if (!isEmptyParagraphNode($from.parent)) return undefined;

        const nodeDecoration = Decoration.node($from.before(), $from.after(), {
          'data-placeholder': placeholder,
        });
        return DecorationSet.create(state.doc, [nodeDecoration]);
      },
    },
  });
}
