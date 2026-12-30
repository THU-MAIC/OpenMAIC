import type { Node, NodeSpec } from 'prosemirror-model';
import { nodes as basicNodes } from 'prosemirror-schema-basic';
import { listItem as baseListItem } from 'prosemirror-schema-list';
import { inlineMath } from './inlineMath';

type DomAttrs = Record<string, number | string>;

const CSS_LENGTH_RE = /^-?(?:\d+|\d*\.\d+)(?:px|pt|pc|mm|cm|in|rem|em|ex|ch|vw|vh|vmin|vmax|%)$/i;
const EM_LENGTH_RE = /^-?(?:\d+|\d*\.\d+)em$/i;
const ALIGN_RE = /(left|right|center|justify)/;

const ALLOWED_WHITE_SPACE = new Set([
  'normal',
  'nowrap',
  'pre',
  'pre-wrap',
  'pre-line',
  'break-spaces',
]);

const INLINE_BOX_STYLE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['height', 'height'],
  ['verticalAlign', 'vertical-align'],
  ['margin', 'margin'],
  ['marginTop', 'margin-top'],
  ['marginRight', 'margin-right'],
  ['marginBottom', 'margin-bottom'],
  ['marginLeft', 'margin-left'],
  ['padding', 'padding'],
  ['paddingTop', 'padding-top'],
  ['paddingRight', 'padding-right'],
  ['paddingBottom', 'padding-bottom'],
  ['paddingLeft', 'padding-left'],
  ['boxSizing', 'box-sizing'],
];

const PARAGRAPH_STYLE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['fontsize', 'font-size'],
  ['lineHeight', 'line-height'],
  ['marginLeft', 'margin-left'],
  ['marginTop', 'margin-top'],
  ['marginBottom', 'margin-bottom'],
  ['paddingTop', 'padding-top'],
  ['whiteSpace', 'white-space'],
];

function serializeStyleEntries(entries: ReadonlyArray<readonly [string, string]>): string {
  let css = '';
  for (const [prop, val] of entries) {
    if (val) css += `${prop}: ${val};`;
  }
  return css;
}

function readListStyleAttrs(element: HTMLElement): DomAttrs {
  const attrs: DomAttrs = {};
  const { listStyleType, fontSize, color } = element.style;
  if (listStyleType) attrs.listStyleType = listStyleType;
  if (fontSize) attrs.fontsize = fontSize;
  if (color) attrs.color = color;
  return attrs;
}

function serializeListStyle(node: Node): string {
  return serializeStyleEntries([
    ['list-style-type', node.attrs.listStyleType],
    ['font-size', node.attrs.fontsize],
    ['color', node.attrs.color],
  ]);
}

function parseParagraphTextIndent(raw: string): { textIndent: number; textIndentCss: string } {
  if (!raw) return { textIndent: 0, textIndentCss: '' };
  if (EM_LENGTH_RE.test(raw)) {
    return { textIndent: parseFloat(raw), textIndentCss: '' };
  }
  if (/px/i.test(raw)) {
    const level = Math.floor(parseFloat(raw) / 16) || 1;
    return { textIndent: level, textIndentCss: raw };
  }
  if (CSS_LENGTH_RE.test(raw)) {
    return { textIndent: 0, textIndentCss: raw };
  }
  return { textIndent: 0, textIndentCss: '' };
}

/** Fixed-width tab column node that owns its inline content without coalescing adjacent columns. */
const pptxTabColumn: NodeSpec = {
  inline: true,
  group: 'inline',
  content: 'inline*',
  selectable: false,
  whitespace: 'pre',
  attrs: {
    width: { default: '' },
  },
  parseDOM: [
    {
      tag: 'span[data-pptx-tab-column="true"]',
      priority: 100,
      preserveWhitespace: 'full',
      getAttrs: (dom) => {
        const { width } = (dom as HTMLElement).style;
        return CSS_LENGTH_RE.test(width) ? { width } : false;
      },
    },
  ],
  toDOM: (node) => [
    'span',
    {
      'data-pptx-tab-column': 'true',
      style: `display: inline-block; width: ${node.attrs.width}; min-width: max-content; text-align: left; text-indent: 0; white-space: pre;`,
    },
    0,
  ],
};

/** Editable fixed-width inline box that preserves layout styling even across mixed inner marks. */
const inlineTextBox: NodeSpec = {
  inline: true,
  group: 'inline',
  content: 'inline*',
  selectable: false,
  attrs: {
    width: {},
    minWidth: { default: '' },
    textAlign: { default: '' },
    height: { default: '' },
    verticalAlign: { default: '' },
    margin: { default: '' },
    marginTop: { default: '' },
    marginRight: { default: '' },
    marginBottom: { default: '' },
    marginLeft: { default: '' },
    padding: { default: '' },
    paddingTop: { default: '' },
    paddingRight: { default: '' },
    paddingBottom: { default: '' },
    paddingLeft: { default: '' },
    textIndent: { default: '' },
    boxSizing: { default: '' },
  },
  parseDOM: [
    {
      tag: 'span',
      priority: 60,
      getAttrs: (dom) => {
        const el = dom as HTMLElement;
        const { style } = el;
        const hasEditableBody =
          Boolean(el.textContent?.trim()) || el.dataset.inlineTextBox === 'true';
        if (
          !hasEditableBody ||
          style.display !== 'inline-block' ||
          !CSS_LENGTH_RE.test(style.width)
        ) {
          return false;
        }
        return {
          width: style.width,
          minWidth: style.minWidth === 'max-content' ? 'max-content' : '',
          textAlign: style.textAlign === 'left' ? 'left' : '',
          height: style.height,
          verticalAlign: style.verticalAlign,
          margin: style.margin,
          marginTop: style.marginTop,
          marginRight: style.marginRight,
          marginBottom: style.marginBottom,
          marginLeft: style.marginLeft,
          padding: style.padding,
          paddingTop: style.paddingTop,
          paddingRight: style.paddingRight,
          paddingBottom: style.paddingBottom,
          paddingLeft: style.paddingLeft,
          textIndent: style.textIndent === '0px' || style.textIndent === '0' ? '0' : '',
          boxSizing: style.boxSizing === 'border-box' ? 'border-box' : '',
        };
      },
    },
  ],
  toDOM: (node) => {
    const entries: Array<[string, string]> = [
      ['display', 'inline-block'],
      ['width', node.attrs.width],
    ];
    if (node.attrs.minWidth === 'max-content') entries.push(['min-width', 'max-content']);
    if (node.attrs.textAlign === 'left') entries.push(['text-align', 'left']);
    for (const [attrKey, cssProp] of INLINE_BOX_STYLE_PAIRS) {
      if (attrKey === 'boxSizing') continue;
      if (node.attrs[attrKey]) entries.push([cssProp, node.attrs[attrKey]]);
    }
    if (node.attrs.textIndent) entries.push(['text-indent', '0']);
    if (node.attrs.boxSizing) entries.push(['box-sizing', node.attrs.boxSizing]);

    return ['span', { 'data-inline-text-box': 'true', style: serializeStyleEntries(entries) }, 0];
  },
};

/** Empty inline-block spacer atom used for fixed horizontal spacing. */
const inlineSpacer: NodeSpec = {
  inline: true,
  group: 'inline',
  atom: true,
  selectable: false,
  attrs: {
    width: { default: '' },
  },
  parseDOM: [
    {
      tag: 'span',
      getAttrs: (dom) => {
        const el = dom as HTMLElement;
        const { display, width } = el.style;
        if (el.textContent?.trim() || display !== 'inline-block' || !CSS_LENGTH_RE.test(width)) {
          return false;
        }
        return { width };
      },
    },
  ],
  toDOM: (node) => ['span', { style: `display: inline-block; width: ${node.attrs.width};` }],
};

/** Block wrapper preserving imported text frame padding and inset metadata. */
const textContainer: NodeSpec = {
  defining: true,
  isolating: true,
  group: 'block',
  content: 'block+',
  attrs: {
    padding: { default: '' },
    pptxTextInsets: { default: false },
  },
  parseDOM: [
    {
      tag: 'div',
      getAttrs: (dom) => {
        const el = dom as HTMLElement;
        const padding = el.style.padding;
        const pptxTextInsets = el.getAttribute('data-pptx-text-insets') === 'true';
        return padding || pptxTextInsets ? { padding, pptxTextInsets } : false;
      },
    },
  ],
  toDOM: (node) => {
    const attrs: DomAttrs = {};
    if (node.attrs.padding) attrs.style = `padding: ${node.attrs.padding};`;
    if (node.attrs.pptxTextInsets) attrs['data-pptx-text-insets'] = 'true';
    return ['div', attrs, 0];
  },
};

const orderedList: NodeSpec = {
  content: 'list_item+',
  group: 'block',
  attrs: {
    order: { default: 1 },
    listStyleType: { default: '' },
    fontsize: { default: '' },
    color: { default: '' },
  },
  parseDOM: [
    {
      tag: 'ol',
      getAttrs: (dom) => {
        const el = dom as HTMLElement;
        const rawStart = el.hasAttribute('start') ? el.getAttribute('start') : null;
        return {
          order: rawStart ? +rawStart : 1,
          ...readListStyleAttrs(el),
        };
      },
    },
  ],
  toDOM: (node) => {
    const attrs: DomAttrs = { style: serializeListStyle(node) };
    if (node.attrs.order !== 1) attrs.start = node.attrs.order;
    return ['ol', attrs, 0];
  },
};

const bulletList: NodeSpec = {
  content: 'list_item+',
  group: 'block',
  attrs: {
    listStyleType: { default: '' },
    fontsize: { default: '' },
    color: { default: '' },
  },
  parseDOM: [
    {
      tag: 'ul',
      getAttrs: (dom) => readListStyleAttrs(dom as HTMLElement),
    },
  ],
  toDOM: (node) => ['ul', { style: serializeListStyle(node) }, 0],
};

const listItem: NodeSpec = {
  ...baseListItem,
  content: 'paragraph block*',
  group: 'block',
};

const paragraph: NodeSpec = {
  content: 'inline*',
  group: 'block',
  attrs: {
    align: { default: '' },
    indent: { default: 0 },
    textIndent: { default: 0 },
    // Preserves imported non-em CSS lengths (such as px or rem) verbatim so
    // editing does not distort indentation relative to non-16px font sizes.
    textIndentCss: { default: '' },
    fontsize: { default: '' },
    lineHeight: { default: '' },
    marginLeft: { default: '' },
    marginTop: { default: '' },
    marginBottom: { default: '' },
    paddingTop: { default: '' },
    whiteSpace: { default: '' },
  },
  parseDOM: [
    {
      tag: 'p',
      getAttrs: (dom) => {
        const el = dom as HTMLElement;
        const { style } = el;
        const rawAlign = el.getAttribute('align') || style.textAlign || '';
        const align = ALIGN_RE.test(rawAlign) ? rawAlign : '';
        const { textIndent, textIndentCss } = parseParagraphTextIndent(style.textIndent);
        const indent = Number(el.getAttribute('data-indent') || 0);

        return {
          align,
          indent,
          textIndent,
          textIndentCss,
          fontsize: style.fontSize,
          lineHeight: style.lineHeight,
          marginLeft: style.marginLeft,
          marginTop: style.marginTop,
          marginBottom: style.marginBottom,
          paddingTop: style.paddingTop,
          whiteSpace: ALLOWED_WHITE_SPACE.has(style.whiteSpace) ? style.whiteSpace : '',
        };
      },
    },
    { tag: 'img', ignore: true },
    { tag: 'pre', skip: true },
  ],
  toDOM: (node) => {
    const entries: Array<[string, string]> = [];
    if (node.attrs.align) entries.push(['text-align', node.attrs.align]);
    if (node.attrs.textIndentCss) {
      entries.push(['text-indent', node.attrs.textIndentCss]);
    } else if (node.attrs.textIndent) {
      entries.push(['text-indent', `${node.attrs.textIndent}em`]);
    }
    for (const [attrKey, cssProp] of PARAGRAPH_STYLE_PAIRS) {
      if (node.attrs[attrKey]) entries.push([cssProp, node.attrs[attrKey]]);
    }

    const attrs: DomAttrs = { style: serializeStyleEntries(entries) };
    if (node.attrs.indent) attrs['data-indent'] = node.attrs.indent;
    return ['p', attrs, 0];
  },
};

const schemaNodes = {
  doc: basicNodes.doc,
  paragraph,
  blockquote: basicNodes.blockquote,
  hard_break: basicNodes.hard_break,
  text: basicNodes.text,
  inline_math: inlineMath,
  text_container: textContainer,
  ordered_list: orderedList,
  bullet_list: bulletList,
  list_item: listItem,
  inline_spacer: inlineSpacer,
  pptx_tab_column: pptxTabColumn,
  inline_text_box: inlineTextBox,
};

export default schemaNodes;
