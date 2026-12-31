import katex from 'katex';
import { safeKatexOptions } from '@openmaic/dsl';
import { MAX_INLINE_MATH_SOURCE } from '@openmaic/renderer';
import type { NodeSpec } from 'prosemirror-model';

const INLINE_MATH_ATTR = 'data-inline-math';
const TEX_ANNOTATION_SELECTOR = 'annotation[encoding="application/x-tex"]';

function renderMathAtom(latex: string): HTMLElement {
  const wrapper = document.createElement('span');
  let output: HTMLElement = wrapper;

  if (latex.length > MAX_INLINE_MATH_SOURCE) {
    wrapper.textContent = latex;
  } else if (latex.trim().length > 0) {
    try {
      katex.render(
        latex,
        wrapper,
        safeKatexOptions({
          displayMode: false,
          throwOnError: false,
        }),
      );
      output = (wrapper.firstElementChild as HTMLElement | null) ?? wrapper;
    } catch {
      wrapper.textContent = latex;
    }
  }

  output.setAttribute(INLINE_MATH_ATTR, latex);
  output.setAttribute('contenteditable', 'false');
  return output;
}

/** Opaque inline atom for KaTeX-rendered formulas so nested MathML is never parsed as prose. */
export const inlineMath: NodeSpec = {
  inline: true,
  group: 'inline',
  atom: true,
  attrs: { latex: { default: '' } },
  leafText: (node) => (typeof node.attrs.latex === 'string' ? node.attrs.latex : ''),
  parseDOM: [
    {
      tag: `span[${INLINE_MATH_ATTR}]`,
      priority: 100,
      getAttrs: (dom) => {
        const latex = (dom as HTMLElement).getAttribute(INLINE_MATH_ATTR);
        return latex !== null ? { latex } : false;
      },
    },
    {
      tag: 'span.katex',
      priority: 100,
      getAttrs: (dom) => {
        const latex = (dom as HTMLElement).querySelector(TEX_ANNOTATION_SELECTOR)?.textContent;
        return latex ? { latex } : false;
      },
    },
  ],
  toDOM: (node) => renderMathAtom(typeof node.attrs.latex === 'string' ? node.attrs.latex : ''),
};
