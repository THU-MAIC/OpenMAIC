import type { MarkSpec } from 'prosemirror-model';
import { marks as basicMarks } from 'prosemirror-schema-basic';

const UNSAFE_FONT_FAMILY_CHARS = /["\\]/;
const FONT_QUOTE_CHARS = /["']/g;

function inlineStyleMark(attrName: string, cssProperty: string): MarkSpec {
  return {
    attrs: { [attrName]: {} },
    inline: true,
    group: 'inline',
    parseDOM: [
      {
        style: cssProperty,
        getAttrs: (value) => (value ? { [attrName]: value } : {}),
      },
    ],
    toDOM: (mark) => {
      const val = mark.attrs[attrName];
      const style = val ? `${cssProperty}: ${val};` : '';
      return ['span', { style }, 0];
    },
  };
}

const subscript: MarkSpec = {
  excludes: 'subscript',
  parseDOM: [
    { tag: 'sub' },
    {
      style: 'vertical-align',
      getAttrs: (value) => (value === 'sub' ? null : false),
    },
  ],
  toDOM: () => ['sub', 0],
};

const superscript: MarkSpec = {
  excludes: 'superscript',
  parseDOM: [
    { tag: 'sup' },
    {
      style: 'vertical-align',
      getAttrs: (value) => (value === 'super' ? null : false),
    },
  ],
  toDOM: () => ['sup', 0],
};

const strikethrough: MarkSpec = {
  parseDOM: [
    { tag: 'strike' },
    {
      style: 'text-decoration',
      getAttrs: (value) => (value === 'line-through' ? null : false),
    },
    {
      style: 'text-decoration-line',
      getAttrs: (value) => (value === 'line-through' ? null : false),
    },
  ],
  toDOM: () => ['span', { style: 'text-decoration-line: line-through;' }, 0],
};

const underline: MarkSpec = {
  parseDOM: [
    { tag: 'u' },
    {
      style: 'text-decoration',
      getAttrs: (value) => (value === 'underline' ? null : false),
    },
    {
      style: 'text-decoration-line',
      getAttrs: (value) => (value === 'underline' ? null : false),
    },
  ],
  toDOM: () => ['span', { style: 'text-decoration: underline;' }, 0],
};

const forecolor = inlineStyleMark('color', 'color');
const backcolor = inlineStyleMark('backcolor', 'background-color');
const fontsize = inlineStyleMark('fontsize', 'font-size');
const letterSpacing = inlineStyleMark('letterSpacing', 'letter-spacing');

const fontname: MarkSpec = {
  attrs: { fontname: {} },
  inline: true,
  group: 'inline',
  parseDOM: [
    {
      style: 'font-family',
      getAttrs: (raw) => ({
        fontname: typeof raw === 'string' ? raw.replace(FONT_QUOTE_CHARS, '') : '',
      }),
    },
  ],
  toDOM: (mark) => {
    const family = mark.attrs.fontname;
    // Quote the family name so spaces and trailing digits remain valid CSS,
    // while blocking quotes or backslashes that could break out of the string.
    const style =
      typeof family === 'string' && family.length > 0 && !UNSAFE_FONT_FAMILY_CHARS.test(family)
        ? `font-family: "${family}";`
        : '';
    return ['span', { style }, 0];
  },
};

const link: MarkSpec = {
  attrs: {
    href: {},
    title: { default: null },
    target: { default: '_blank' },
  },
  inclusive: false,
  parseDOM: [
    {
      tag: 'a[href]',
      getAttrs: (dom) => {
        const element = dom as HTMLElement;
        return {
          href: element.getAttribute('href'),
          title: element.getAttribute('title'),
        };
      },
    },
  ],
  toDOM: (mark) => ['a', mark.attrs, 0],
};

const mark: MarkSpec = {
  attrs: {
    index: { default: null },
  },
  parseDOM: [
    {
      tag: 'mark',
      getAttrs: (dom) => ({
        index: (dom as HTMLElement).dataset.index,
      }),
    },
  ],
  toDOM: (markNode) => ['mark', { 'data-index': markNode.attrs.index }, 0],
};

// Keep fontname ahead of fontsize so serialized font-family wraps font-size
// and prevents the host system font from shifting Latin baselines.
const schemaMarks = {
  em: basicMarks.em,
  strong: basicMarks.strong,
  fontname,
  fontsize,
  letterSpacing,
  code: basicMarks.code,
  forecolor,
  backcolor,
  subscript,
  superscript,
  strikethrough,
  underline,
  link,
  mark,
};

export default schemaMarks;
