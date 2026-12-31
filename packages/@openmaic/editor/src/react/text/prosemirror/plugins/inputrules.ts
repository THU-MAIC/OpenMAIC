import type { NodeType, Schema } from 'prosemirror-model';
import {
  InputRule,
  ellipsis,
  emDash,
  inputRules,
  smartQuotes,
  wrappingInputRule,
} from 'prosemirror-inputrules';

const INLINE_CODE_RE = /(?:^|\s)((?:`)((?:[^`]+))(?:`))$/;
const AUTO_LINK_RE = /(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+\.?(?:\d+)?(?:\/\S*)?$/;

function createBlockquoteRule(nodeType: NodeType) {
  return wrappingInputRule(/^\s*>\s$/, nodeType);
}

function createOrderedListRule(nodeType: NodeType) {
  return wrappingInputRule(
    /^(\d+)\.\s$/,
    nodeType,
    (match) => ({ order: Number(match[1]) }),
    (match, node) => node.childCount + node.attrs.order === Number(match[1]),
  );
}

function createBulletListRule(nodeType: NodeType) {
  return wrappingInputRule(/^\s*([-+*])\s$/, nodeType);
}

function createInlineCodeRule() {
  return new InputRule(INLINE_CODE_RE, (state, match, start, end) => {
    const codeText = match[2];
    const codeMark = state.schema.marks.code.create();
    return state.tr
      .insertText(`${codeText} `, start, end)
      .addMark(start, start + codeText.length, codeMark);
  });
}

function createAutoLinkRule() {
  return new InputRule(AUTO_LINK_RE, (state, match, start, end) => {
    const href = match[0];
    const linkMark = state.schema.marks.link.create({ href, title: href });
    return state.tr.insertText(href, start, end).addMark(start, start + href.length, linkMark);
  });
}

export function buildInputRules(schema: Schema) {
  return inputRules({
    rules: [
      ...smartQuotes,
      ellipsis,
      emDash,
      createBlockquoteRule(schema.nodes.blockquote),
      createOrderedListRule(schema.nodes.ordered_list),
      createBulletListRule(schema.nodes.bullet_list),
      createInlineCodeRule(),
      createAutoLinkRule(),
    ],
  });
}
