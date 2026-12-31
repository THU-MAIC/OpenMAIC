import { chainCommands, liftEmptyBlock, splitBlock } from 'prosemirror-commands';
import type { Node, NodeType } from 'prosemirror-model';
import { splitListItem } from 'prosemirror-schema-list';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { isInlineContainer } from '../inlineContainerMarks';

function containsOnlyInlineContainers(paragraph: Node): boolean {
  let wrappersOnly = true;
  paragraph.descendants((child) => {
    if (!isInlineContainer(child)) wrappersOnly = false;
  });
  return wrappersOnly;
}

function replayIntoTransaction(baseTr: Transaction, followUp: Transaction): Transaction {
  for (const step of followUp.steps) {
    baseTr.step(step);
  }
  baseTr.setSelection(followUp.selection.getBookmark().resolve(baseTr.doc));
  return baseTr;
}

/**
 * Handle Enter inside editable inline containers nested within list items by
 * splitting both the inline wrapper/paragraph and the enclosing list item.
 */
export function splitListItemInInlineContainer(itemType: NodeType): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    let textblockDepth = $from.depth;
    while (textblockDepth > 0 && !$from.node(textblockDepth).isTextblock) {
      textblockDepth--;
    }

    if (
      textblockDepth < 2 ||
      ($from.depth === textblockDepth && $to.depth === textblockDepth) ||
      $from.node(textblockDepth - 1).type !== itemType ||
      $to.sharedDepth($from.pos) < textblockDepth
    ) {
      return false;
    }

    // Treat a paragraph containing only empty inline wrappers like an empty
    // list item so Enter exits or outdents the list, while preserving atoms.
    if (state.selection.empty && containsOnlyInlineContainers($from.node(textblockDepth))) {
      const start = $from.start(textblockDepth);
      const tr = state.tr.delete(start, $from.end(textblockDepth));
      tr.setSelection(TextSelection.create(tr.doc, start));
      const clearedState = EditorState.create({ doc: tr.doc, selection: tr.selection });

      return chainCommands(
        splitListItem(itemType),
        liftEmptyBlock,
        splitBlock,
      )(
        clearedState,
        dispatch &&
          ((nextTr) => {
            dispatch(replayIntoTransaction(tr, nextTr).scrollIntoView());
          }),
      );
    }

    // Delete any active selection first so splitBlock sees the resulting depth.
    const tr = state.tr.deleteSelection();
    const afterDelete = EditorState.create({ doc: tr.doc, selection: tr.selection });

    return splitBlock(
      afterDelete,
      dispatch &&
        ((splitTr) => {
          replayIntoTransaction(tr, splitTr);
          const secondParagraphPos = tr.selection.$from.before(textblockDepth);
          dispatch(tr.split(secondParagraphPos).scrollIntoView());
        }),
    );
  };
}
