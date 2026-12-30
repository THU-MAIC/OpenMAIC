import { Fragment, Slice, type Mark, type Node } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';

const INLINE_CONTAINER_TYPES = new Set(['inline_text_box', 'pptx_tab_column']);
const CONTEXT_MARK_NAMES = new Set(['fontname', 'fontsize', 'subscript', 'superscript']);
const GLYPH_SENSITIVE_MARKS = new Set(['strong', 'em', 'code']);
const SCRIPT_MARK_NAMES = new Set(['subscript', 'superscript']);
const SIZE_CONTEXT_MARKS = new Set(['fontsize', 'subscript', 'superscript']);
const GLYPH_UNIT_RE = /[\d.](?:ch|ex)\b/i;
const COMPUTED_PX_RE = /^[\d.]+px$/;
const ABSOLUTE_CSS_LENGTH_RE = /^([\d.]+)(px|pt|pc|in|cm|mm)$/i;

export function isInlineContainer(node: Node): boolean {
  return INLINE_CONTAINER_TYPES.has(node.type.name);
}

function hasGlyphUnitAttribute(node: Node): boolean {
  for (const value of Object.values(node.attrs)) {
    if (typeof value === 'string' && GLYPH_UNIT_RE.test(value)) return true;
  }
  for (let i = 0; i < node.childCount; i++) {
    if (hasGlyphUnitAttribute(node.child(i))) return true;
  }
  return false;
}

function mergeMarkSets(base: readonly Mark[], overlay: readonly Mark[]): readonly Mark[] {
  let merged = base;
  for (const mark of overlay) {
    merged = mark.addToSet(merged);
  }
  return merged;
}

function measureScriptScale(element: Element | null | undefined, markName: string): number {
  const tagName = markName === 'superscript' ? 'sup' : markName === 'subscript' ? 'sub' : '';
  const scriptEl = tagName ? element?.closest(tagName) : null;
  const win = scriptEl?.ownerDocument.defaultView;
  if (!scriptEl?.parentElement || !win) return 1;

  const parentPx = Number.parseFloat(win.getComputedStyle(scriptEl.parentElement).fontSize);
  const scriptPx = Number.parseFloat(win.getComputedStyle(scriptEl).fontSize);
  return parentPx > 0 && scriptPx > 0 ? scriptPx / parentPx : 1;
}

function resolveElementAtPos(
  view: EditorView | undefined,
  node: Node,
  pos: number,
): Element | null {
  if (!view?.domAtPos) return null;
  const domNode = node.isText ? view.domAtPos(pos, 1).node : view.nodeDOM(pos);
  if (!domNode) return null;
  return domNode.nodeType === 1 ? (domNode as Element) : domNode.parentElement;
}

function resolveAbsoluteCopiedFontSize(
  marks: readonly Mark[],
  node: Node,
  pos: number,
  view?: EditorView,
): readonly Mark[] {
  const fontSizeMark = marks.find((mark) => mark.type.name === 'fontsize');
  if (!fontSizeMark) return marks;

  const element = resolveElementAtPos(view, node, pos);
  const win = element?.ownerDocument.defaultView;
  if (!element || !win) return marks;

  const computedSize = win.getComputedStyle(element).fontSize;
  if (!COMPUTED_PX_RE.test(computedSize)) return marks;

  // Sub/sup marks serialize inside the font-size span; divide out their
  // computed scale factor so re-serialization applies the reduction once.
  let unscaledPx = Number.parseFloat(computedSize);
  for (const mark of marks) {
    unscaledPx /= measureScriptScale(element, mark.type.name);
  }

  return fontSizeMark.type
    .create({ ...fontSizeMark.attrs, fontsize: `${Number(unscaledPx.toFixed(4))}px` })
    .addToSet(marks);
}

/**
 * Push editable semantic marks down from inline containers onto their content
 * while keeping typographic context marks (font family/size, sub/sup, and
 * glyph-unit styles) on the container wrapper itself.
 */
export function normalizeInlineContainerMarks(node: Node, inherited: readonly Mark[] = []): Node {
  const combinedMarks = mergeMarkSets(inherited, node.marks);
  if (node.isLeaf) return node.mark(combinedMarks);

  const container = isInlineContainer(node);
  const glyphUnits = container && hasGlyphUnitAttribute(node);

  const wrapperMarks: Mark[] = [];
  const pushedMarks: Mark[] = [];
  for (const mark of combinedMarks) {
    const keepOnWrapper =
      CONTEXT_MARK_NAMES.has(mark.type.name) ||
      (glyphUnits && GLYPH_SENSITIVE_MARKS.has(mark.type.name));
    if (keepOnWrapper) wrapperMarks.push(mark);
    else pushedMarks.push(mark);
  }

  const nextChildren: Node[] = [];
  node.forEach((child) => {
    nextChildren.push(normalizeInlineContainerMarks(child, container ? pushedMarks : []));
  });

  return node.copy(Fragment.fromArray(nextChildren)).mark(container ? wrapperMarks : combinedMarks);
}

/**
 * Carry marks from open inline-container wrappers onto copied children so
 * pasting a partial slice outside the container retains its visual styling.
 */
export function preserveOpenContainerMarks(slice: Slice, view?: EditorView): Slice {
  const visit = (
    node: Node,
    openStart: number,
    openEnd: number,
    pos: number,
    inherited: readonly Mark[],
  ): Node => {
    const combinedMarks = mergeMarkSets(inherited, node.marks);
    const isOpenContainer = isInlineContainer(node) && (openStart > 0 || openEnd > 0);
    const needsFontResolution = inherited.some((mark) => SIZE_CONTEXT_MARKS.has(mark.type.name));

    const resolveMarks = () =>
      needsFontResolution
        ? resolveAbsoluteCopiedFontSize(combinedMarks, node, pos, view)
        : combinedMarks;

    if (node.isLeaf) return node.mark(resolveMarks());

    const nextChildren: Node[] = [];
    node.forEach((child, offset, index) => {
      nextChildren.push(
        visit(
          child,
          index === 0 ? openStart - 1 : 0,
          index === node.childCount - 1 ? openEnd - 1 : 0,
          pos + offset + 1,
          isOpenContainer ? combinedMarks : [],
        ),
      );
    });

    return node.copy(Fragment.fromArray(nextChildren)).mark(isOpenContainer ? [] : resolveMarks());
  };

  const basePos = (view?.state?.selection.from ?? slice.openStart) - slice.openStart;
  const nextChildren: Node[] = [];
  slice.content.forEach((node, offset, index) => {
    nextChildren.push(
      visit(
        node,
        index === 0 ? slice.openStart : 0,
        index === slice.content.childCount - 1 ? slice.openEnd : 0,
        basePos + offset,
        [],
      ),
    );
  });

  return new Slice(Fragment.fromArray(nextChildren), slice.openStart, slice.openEnd);
}

/**
 * Strip duplicate subscript/superscript marks when pasting an open slice into
 * a container that already applies the same script mark, adjusting explicit
 * absolute font sizes so the rendered glyph size remains unchanged.
 */
export function removeInheritedScriptDuplicates(
  slice: Slice,
  inherited: readonly Mark[],
  view?: EditorView,
): Slice {
  const inheritedScripts = inherited.filter((mark) => SCRIPT_MARK_NAMES.has(mark.type.name));
  if (inheritedScripts.length === 0) return slice;

  const destinationDom = view?.domAtPos(view.state.selection.from).node;
  const destinationEl =
    destinationDom?.nodeType === 1
      ? (destinationDom as Element)
      : (destinationDom?.parentElement ?? null);

  const visit = (node: Node, openStart: number, openEnd: number): Node => {
    if (isInlineContainer(node) && openStart <= 0 && openEnd <= 0) return node;

    const nextChildren: Node[] = [];
    node.forEach((child, _offset, index) => {
      nextChildren.push(
        visit(
          child,
          index === 0 ? openStart - 1 : 0,
          index === node.childCount - 1 ? openEnd - 1 : 0,
        ),
      );
    });

    let nextMarks = node.marks.filter(
      (mark) => !inheritedScripts.some((script) => script.eq(mark)),
    );
    const fontSizeMark = nextMarks.find((mark) => mark.type.name === 'fontsize');
    const parsedLength = fontSizeMark
      ? ABSOLUTE_CSS_LENGTH_RE.exec(fontSizeMark.attrs.fontsize)
      : null;

    if (fontSizeMark && parsedLength) {
      const strippedScripts = inheritedScripts.filter((script) => script.isInSet(node.marks));
      const scaleFactor = strippedScripts.reduce(
        (acc, script) => acc * measureScriptScale(destinationEl, script.type.name),
        1,
      );
      if (scaleFactor !== 1) {
        const scaledValue = Number((Number(parsedLength[1]) * scaleFactor).toFixed(4));
        nextMarks = fontSizeMark.type
          .create({ ...fontSizeMark.attrs, fontsize: `${scaledValue}${parsedLength[2]}` })
          .addToSet(nextMarks) as Mark[];
      }
    }

    const updated = node.isLeaf ? node : node.copy(Fragment.fromArray(nextChildren));
    return updated.mark(nextMarks);
  };

  const nextChildren: Node[] = [];
  slice.content.forEach((node, _offset, index) => {
    nextChildren.push(
      visit(
        node,
        index === 0 ? slice.openStart : 0,
        index === slice.content.childCount - 1 ? slice.openEnd : 0,
      ),
    );
  });

  return new Slice(Fragment.fromArray(nextChildren), slice.openStart, slice.openEnd);
}
