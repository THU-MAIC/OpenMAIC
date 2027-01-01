import type { Schema } from 'prosemirror-model';
import { AllSelection, TextSelection, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { isList } from '../utils';

type IndentAttr = 'indent' | 'textIndent';

const MIN_INDENT_LEVEL = 0;
const MAX_INDENT_LEVEL = 8;

function clampIndent(value: number): number {
  return Math.max(MIN_INDENT_LEVEL, Math.min(MAX_INDENT_LEVEL, value));
}

function updateBlockIndent(
  tr: Transaction,
  pos: number,
  delta: number,
  attr: IndentAttr,
): Transaction {
  const node = tr.doc.nodeAt(pos);
  if (!node) return tr;

  const current = Number(node.attrs[attr] || 0);
  const next = clampIndent(current + delta);
  if (next === current) return tr;

  // Switching via toolbar indent supersedes any imported CSS length and uses
  // the editor's canonical em-step representation.
  const nextAttrs = {
    ...node.attrs,
    [attr]: next,
    ...(attr === 'textIndent' ? { textIndentCss: '' } : null),
  };

  return tr.setNodeMarkup(pos, node.type, nextAttrs, node.marks);
}

function adjustSelectionIndent(
  tr: Transaction,
  schema: Schema,
  delta: number,
  attr: IndentAttr,
): Transaction {
  const { selection, doc } = tr;
  if (!(selection instanceof TextSelection || selection instanceof AllSelection)) return tr;

  let nextTr = tr;
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type.name === 'paragraph' || node.type.name === 'blockquote') {
      nextTr = updateBlockIndent(nextTr, pos, delta, attr);
      return false;
    }
    return !isList(node, schema);
  });
  return nextTr;
}

function runIndentCommand(view: EditorView, delta: number, attr: IndentAttr): boolean {
  const { state } = view;
  const tr = adjustSelectionIndent(
    state.tr.setSelection(state.selection),
    state.schema,
    delta,
    attr,
  );
  if (!tr.docChanged) return false;
  view.dispatch(tr);
  return true;
}

export function indentCommand(view: EditorView, delta: number): boolean {
  return runIndentCommand(view, delta, 'indent');
}

export function textIndentCommand(view: EditorView, delta: number): boolean {
  return runIndentCommand(view, delta, 'textIndent');
}
