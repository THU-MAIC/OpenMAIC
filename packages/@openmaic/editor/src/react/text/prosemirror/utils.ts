import type { Mark, MarkType, Node, NodeType, ResolvedPos, Schema } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState, type Selection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

export type TextAlignment = 'left' | 'right' | 'center';

interface BaseTextDefaults {
  color: string;
  backcolor: string;
  fontsize: string;
  fontname: string;
  align: TextAlignment;
}

const FALLBACK_TEXT_DEFAULTS: BaseTextDefaults = {
  color: '#000000',
  backcolor: '',
  fontsize: '16px',
  fontname: '',
  align: 'left',
};

export interface AncestorMatch {
  pos: number;
  start: number;
  depth: number;
  node: Node;
}

export interface MarkSpanMatch {
  mark: Mark | null;
  from: { node: Node | null; pos: number };
  to: { node: Node | null; pos: number };
}

export function isList(node: Node, schema: Schema): boolean {
  return node.type === schema.nodes.bullet_list || node.type === schema.nodes.ordered_list;
}

/**
 * Select the full editable text range using a TextSelection rather than an
 * AllSelection so typing over it preserves block attributes and inline marks.
 */
export const selectAllText: Command = (state, dispatch) => {
  const { doc, schema } = state;
  const wrappedByContainer =
    doc.childCount === 1 && doc.firstChild?.type === schema.nodes.text_container;
  const startPos = wrappedByContainer ? 1 : 0;
  const endPos = wrappedByContainer ? doc.content.size - 1 : doc.content.size;
  dispatch?.(
    state.tr.setSelection(TextSelection.between(doc.resolve(startPos), doc.resolve(endPos))),
  );
  return true;
};

export function autoSelectAll(view: EditorView): void {
  if (view.state.selection.empty) {
    selectAllText(view.state, view.dispatch);
  }
}

export function addMark(view: EditorView, mark: Mark, range?: { from: number; to: number }): void {
  const from = range ? range.from : view.state.selection.$from.pos;
  const to = range ? range.to : view.state.selection.$to.pos;
  view.dispatch(view.state.tr.addMark(from, to, mark));
}

export function findNodesWithSameMark(
  doc: Node,
  from: number,
  to: number,
  markType: MarkType,
): MarkSpanMatch | null {
  const findMark = (node: Node | null | undefined): Mark | undefined =>
    node?.marks?.find((mark) => mark.type === markType);

  let targetMark: Mark | null = null;
  let startNode: Node | null = null;
  let endNode: Node | null = null;

  for (let pos = from; pos <= to; pos++) {
    const node = doc.nodeAt(pos);
    const matched = findMark(node);
    if (!matched) return null;
    if (targetMark && matched !== targetMark) return null;
    targetMark ??= matched;
    startNode ??= node;
    endNode = node;
  }

  let startPos = from;
  for (let pos = from - 1; pos > 0; pos--) {
    const node = doc.nodeAt(pos);
    if (findMark(node) !== targetMark) break;
    startPos = pos;
    startNode = node;
  }

  let endPos = to;
  const upperBound = doc.nodeSize - 2;
  for (let pos = to + 1; pos < upperBound; pos++) {
    const node = doc.nodeAt(pos);
    if (findMark(node) !== targetMark) break;
    endPos = pos;
    endNode = node;
  }

  return {
    mark: targetMark,
    from: { node: startNode, pos: startPos },
    to: { node: endNode, pos: endPos },
  };
}

function locateClosestAncestor(
  $pos: ResolvedPos,
  predicate: (node: Node) => boolean,
): AncestorMatch | undefined {
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (predicate(node)) {
      return {
        pos: $pos.before(depth),
        start: $pos.start(depth),
        depth,
        node,
      };
    }
  }
  return undefined;
}

export function findParentNode(
  predicate: (node: Node) => boolean,
): (selection: Selection) => AncestorMatch | undefined {
  return (selection) => locateClosestAncestor(selection.$from, predicate);
}

export function findParentNodeOfType(
  nodeType: NodeType | readonly NodeType[],
): (selection: Selection) => AncestorMatch | undefined {
  const matchesType = (node: Node): boolean =>
    Array.isArray(nodeType) ? nodeType.includes(node.type) : node.type === nodeType;
  return findParentNode(matchesType);
}

export function isActiveOfParentNodeType(nodeTypeName: string, state: EditorState): boolean {
  const targetType = state.schema.nodes[nodeTypeName];
  if (!targetType) return false;
  return Boolean(findParentNodeOfType(targetType)(state.selection));
}

export function getLastTextNode(node: Node | null): Node | null {
  let current = node;
  while (current) {
    if (current.type.name === 'text') return current;
    current = current.lastChild;
  }
  return null;
}

export function getMarkAttrs(view: EditorView): readonly Mark[] {
  const { selection, doc, storedMarks } = view.state;
  const candidate = doc.nodeAt(selection.from) || doc.nodeAt(selection.from - 1);
  const textLeaf = getLastTextNode(candidate);

  let effective: readonly Mark[] = [];
  for (let depth = 1; depth <= selection.$from.depth; depth++) {
    for (const mark of selection.$from.node(depth).marks) {
      effective = mark.addToSet(effective);
    }
  }

  const leafMarks = selection.empty && storedMarks !== null ? storedMarks : (textLeaf?.marks ?? []);
  for (const mark of leafMarks) {
    effective = mark.addToSet(effective);
  }
  return effective;
}

export function getAttrValue(
  marks: readonly Mark[],
  markName: string,
  attrName: string,
): string | null {
  for (const mark of marks) {
    if (mark.type.name === markName && mark.attrs[attrName]) {
      return mark.attrs[attrName];
    }
  }
  return null;
}

export function isActiveMark(marks: readonly Mark[], markName: string): boolean {
  return marks.some((mark) => mark.type.name === markName);
}

export function markActive(state: EditorState, markType: MarkType) {
  const { from, $from, to, empty } = state.selection;
  if (empty) return markType.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, markType);
}

export function getAttrValueInSelection(view: EditorView, attrName: string): string {
  const { selection, doc } = view.state;
  let found = '';
  doc.nodesBetween(selection.from, selection.to, (node) => {
    if (found) return false;
    if (node.attrs[attrName]) {
      found = node.attrs[attrName];
      return false;
    }
    return true;
  });
  return found;
}

export function getTextAttrs(view: EditorView, overrides: Partial<BaseTextDefaults> = {}) {
  const defaults: BaseTextDefaults = { ...FALLBACK_TEXT_DEFAULTS, ...overrides };
  const marks = getMarkAttrs(view);

  return {
    bold: isActiveMark(marks, 'strong'),
    em: isActiveMark(marks, 'em'),
    underline: isActiveMark(marks, 'underline'),
    strikethrough: isActiveMark(marks, 'strikethrough'),
    superscript: isActiveMark(marks, 'superscript'),
    subscript: isActiveMark(marks, 'subscript'),
    code: isActiveMark(marks, 'code'),
    color: getAttrValue(marks, 'forecolor', 'color') || defaults.color,
    backcolor: getAttrValue(marks, 'backcolor', 'backcolor') || defaults.backcolor,
    fontsize: getAttrValue(marks, 'fontsize', 'fontsize') || defaults.fontsize,
    fontname: getAttrValue(marks, 'fontname', 'fontname') || defaults.fontname,
    link: getAttrValue(marks, 'link', 'href') || '',
    align: (getAttrValueInSelection(view, 'align') || defaults.align) as TextAlignment,
    bulletList: isActiveOfParentNodeType('bullet_list', view.state),
    orderedList: isActiveOfParentNodeType('ordered_list', view.state),
    blockquote: isActiveOfParentNodeType('blockquote', view.state),
  };
}

export type TextAttrs = ReturnType<typeof getTextAttrs>;

export function getFontsize(view: EditorView): number {
  const marks = getMarkAttrs(view);
  const raw = getAttrValue(marks, 'fontsize', 'fontsize') || FALLBACK_TEXT_DEFAULTS.fontsize;
  return parseInt(raw, 10);
}

export const defaultRichTextAttrs: TextAttrs = {
  bold: false,
  em: false,
  underline: false,
  strikethrough: false,
  superscript: false,
  subscript: false,
  code: false,
  color: '#000000',
  backcolor: '',
  fontsize: '16px',
  fontname: '',
  link: '',
  align: 'left',
  bulletList: false,
  orderedList: false,
  blockquote: false,
};
