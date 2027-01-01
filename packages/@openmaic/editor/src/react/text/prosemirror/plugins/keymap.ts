import {
  chainCommands,
  createParagraphNear,
  joinDown,
  joinUp,
  liftEmptyBlock,
  newlineInCode,
  selectParentNode,
  splitBlockKeepMarks,
} from 'prosemirror-commands';
import { redo, undo } from 'prosemirror-history';
import { undoInputRule } from 'prosemirror-inputrules';
import type { Schema } from 'prosemirror-model';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import type { Command } from 'prosemirror-state';
import { splitListItemInInlineContainer } from '../commands/splitListItemInInlineContainer';
import { toggleInlineMark } from '../commands/toggleInlineMark';
import { selectAllText } from '../utils';

export function buildKeymap(schema: Schema): Record<string, Command> {
  const { marks, nodes } = schema;
  const enterCommand = chainCommands(
    splitListItem(nodes.list_item),
    splitListItemInInlineContainer(nodes.list_item),
    newlineInCode,
    createParagraphNear,
    liftEmptyBlock,
    splitBlockKeepMarks,
  );

  return {
    'Alt-ArrowUp': joinUp,
    'Alt-ArrowDown': joinDown,
    'Mod-a': selectAllText,
    'Mod-z': undo,
    'Mod-y': redo,
    'Shift-Mod-z': redo,
    Backspace: undoInputRule,
    Escape: selectParentNode,
    'Mod-b': toggleInlineMark(marks.strong),
    'Mod-i': toggleInlineMark(marks.em),
    'Mod-u': toggleInlineMark(marks.underline),
    'Mod-d': toggleInlineMark(marks.strikethrough),
    'Mod-e': toggleInlineMark(marks.code),
    'Mod-;': toggleInlineMark(marks.superscript),
    "Mod-'": toggleInlineMark(marks.subscript),
    Enter: enterCommand,
    'Mod-[': liftListItem(nodes.list_item),
    'Mod-]': sinkListItem(nodes.list_item),
    Tab: sinkListItem(nodes.list_item),
  };
}
