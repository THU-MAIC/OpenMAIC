import { DOMParser } from '@xmldom/xmldom';

// @ts-expect-error — omml2mathml has no type declarations
import omml2mathml from 'omml2mathml';
import mathmlToLatex from 'mathml-to-latex';
const MathMLToLaTeX = mathmlToLatex.MathMLToLaTeX ?? mathmlToLatex;

// ---------------------------------------------------------------------------
// Unicode Mathematical Alphanumeric Symbols normalization
// ---------------------------------------------------------------------------
// PPTX stores math variables using Unicode Mathematical Italic/Bold codepoints
// (e.g. U+1D465 "𝑥" instead of "x", U+1D6FC "𝛼" instead of "α").
//
// Two-stage normalization:
//   1. normalizeOmmlXml (pre-omml2mathml): converts to plain Unicode only
//      (ASCII for Latin, basic Greek for Greek). No LaTeX commands — those
//      would corrupt the XML structure and get split into separate elements.
//   2. postProcessLatex (post-mathml-to-latex): converts remaining basic
//      Greek Unicode to LaTeX commands (\alpha, \beta, etc.) and cleans up
//      HTML entities / invisible operators.

// --- Greek LaTeX command tables (used in stage 2) ---

const GREEK_LOWER_LATEX: Record<number, string> = {
  0x03b1: '\\alpha',
  0x03b2: '\\beta',
  0x03b3: '\\gamma',
  0x03b4: '\\delta',
  0x03b5: '\\epsilon',
  0x03b6: '\\zeta',
  0x03b7: '\\eta',
  0x03b8: '\\theta',
  0x03b9: '\\iota',
  0x03ba: '\\kappa',
  0x03bb: '\\lambda',
  0x03bc: '\\mu',
  0x03bd: '\\nu',
  0x03be: '\\xi',
  0x03c0: '\\pi',
  0x03c1: '\\rho',
  0x03c2: '\\varsigma',
  0x03c3: '\\sigma',
  0x03c4: '\\tau',
  0x03c5: '\\upsilon',
  0x03c6: '\\varphi',
  0x03c7: '\\chi',
  0x03c8: '\\psi',
  0x03c9: '\\omega',
};
const GREEK_UPPER_LATEX: Record<number, string> = {
  0x0391: 'A',
  0x0392: 'B',
  0x0393: '\\Gamma',
  0x0394: '\\Delta',
  0x0395: 'E',
  0x0396: 'Z',
  0x0397: 'H',
  0x0398: '\\Theta',
  0x0399: 'I',
  0x039a: 'K',
  0x039b: '\\Lambda',
  0x039c: 'M',
  0x039d: 'N',
  0x039e: '\\Xi',
  0x039f: 'O',
  0x03a0: '\\Pi',
  0x03a1: 'P',
  0x03a3: '\\Sigma',
  0x03a4: 'T',
  0x03a5: '\\Upsilon',
  0x03a6: '\\Phi',
  0x03a7: 'X',
  0x03a8: '\\Psi',
  0x03a9: '\\Omega',
};

// ---------------------------------------------------------------------------
// Stage 1: Unicode → plain Unicode (for XML pre-processing)
// ---------------------------------------------------------------------------
// Maps Mathematical Alphanumeric variants to BMP equivalents.
// This avoids surrogate-pair splitting in jsdom AND keeps the output
// as single Unicode characters (no multi-char LaTeX commands in XML).

function normalizeMathCharToUnicode(cp: number): string | undefined {
  // Mathematical Bold A-Z / a-z
  if (cp >= 0x1d400 && cp <= 0x1d419) return String.fromCharCode(cp - 0x1d400 + 0x41);
  if (cp >= 0x1d41a && cp <= 0x1d433) return String.fromCharCode(cp - 0x1d41a + 0x61);
  // Mathematical Italic A-Z / a-z (h = U+210E is a gap)
  if (cp >= 0x1d434 && cp <= 0x1d44d) return String.fromCharCode(cp - 0x1d434 + 0x41);
  if (cp === 0x210e) return 'h';
  if (cp >= 0x1d44e && cp <= 0x1d467) return String.fromCharCode(cp - 0x1d44e + 0x61);
  // Mathematical Bold Italic A-Z / a-z
  if (cp >= 0x1d468 && cp <= 0x1d481) return String.fromCharCode(cp - 0x1d468 + 0x41);
  if (cp >= 0x1d482 && cp <= 0x1d49b) return String.fromCharCode(cp - 0x1d482 + 0x61);
  // Mathematical Sans-Serif / Bold Sans-Serif / Monospace (0x1D5A0–0x1D6A3)
  if (cp >= 0x1d5a0 && cp <= 0x1d5b9) return String.fromCharCode(cp - 0x1d5a0 + 0x41);
  if (cp >= 0x1d5ba && cp <= 0x1d5d3) return String.fromCharCode(cp - 0x1d5ba + 0x61);
  if (cp >= 0x1d5d4 && cp <= 0x1d5ed) return String.fromCharCode(cp - 0x1d5d4 + 0x41);
  if (cp >= 0x1d5ee && cp <= 0x1d607) return String.fromCharCode(cp - 0x1d5ee + 0x61);
  if (cp >= 0x1d670 && cp <= 0x1d689) return String.fromCharCode(cp - 0x1d670 + 0x41);
  if (cp >= 0x1d68a && cp <= 0x1d6a3) return String.fromCharCode(cp - 0x1d68a + 0x61);

  // Mathematical Bold / Italic / Bold-Italic Greek → basic Greek Unicode
  // Bold Greek Capitals (Α-Ω): U+1D6A8–U+1D6C0 → U+0391+
  if (cp >= 0x1d6a8 && cp <= 0x1d6c0) return String.fromCodePoint(cp - 0x1d6a8 + 0x0391);
  // Bold Greek Small (α-ω): U+1D6C2–U+1D6DA → U+03B1+
  if (cp >= 0x1d6c2 && cp <= 0x1d6da) return String.fromCodePoint(cp - 0x1d6c2 + 0x03b1);
  // Italic Greek Capitals: U+1D6E2–U+1D6FA → U+0391+
  if (cp >= 0x1d6e2 && cp <= 0x1d6fa) return String.fromCodePoint(cp - 0x1d6e2 + 0x0391);
  // Italic Greek Small: U+1D6FC–U+1D714 → U+03B1+
  if (cp >= 0x1d6fc && cp <= 0x1d714) return String.fromCodePoint(cp - 0x1d6fc + 0x03b1);
  // Bold Italic Greek Capitals: U+1D71C–U+1D734 → U+0391+
  if (cp >= 0x1d71c && cp <= 0x1d734) return String.fromCodePoint(cp - 0x1d71c + 0x0391);
  // Bold Italic Greek Small: U+1D736–U+1D74E → U+03B1+
  if (cp >= 0x1d736 && cp <= 0x1d74e) return String.fromCodePoint(cp - 0x1d736 + 0x03b1);

  // Mathematical Bold Digits 0-9: U+1D7CE–U+1D7D7
  if (cp >= 0x1d7ce && cp <= 0x1d7d7) return String.fromCharCode(cp - 0x1d7ce + 0x30);

  // --- Math Greek "extra" symbols that sit right after each style's letter run ---
  // Each of the 4 styled Greek blocks (Bold/Italic/BoldItalic/SansBold) appends
  // ∇ (before the caps), ∂ (after the small letters) and 6 variant glyphs
  // (ϵ ϑ ϰ ϕ ϱ ϖ). These are OUTSIDE the α–ω ranges above, so without this they
  // leak into the LaTeX as lone surrogates and KaTeX rejects them — breaks every
  // ∂L/∂w gradient formula (反向传播页全中招).
  if (cp === 0x1d6c1 || cp === 0x1d6fb || cp === 0x1d735 || cp === 0x1d76f) return '\u2207'; // ∇
  if (cp === 0x1d6db || cp === 0x1d715 || cp === 0x1d74f || cp === 0x1d789) return '\u2202'; // ∂
  // ϵ ϑ ϰ ϕ ϱ ϖ (variant Greek) → BMP equivalents
  const VARIANT_GREEK = [0x03f5, 0x03d1, 0x03f0, 0x03d5, 0x03f1, 0x03d6];
  for (const start of [0x1d6dc, 0x1d716, 0x1d750, 0x1d78a]) {
    if (cp >= start && cp <= start + 5) return String.fromCodePoint(VARIANT_GREEK[cp - start]);
  }

  return undefined;
}

/**
 * Pre-process OMML XML: normalize Unicode Mathematical Alphanumeric chars
 * to BMP equivalents BEFORE passing to omml2mathml.
 * This avoids surrogate-pair splitting in jsdom (used by omml2mathml in Node).
 * Only produces single Unicode characters — never multi-char LaTeX commands.
 */
function normalizeOmmlXml(xml: string): string {
  return Array.from(xml)
    .map((ch) => {
      const cp = ch.codePointAt(0)!;
      return normalizeMathCharToUnicode(cp) ?? ch;
    })
    .join('');
}

// ---------------------------------------------------------------------------
// Stage 2: LaTeX post-processing
// ---------------------------------------------------------------------------
// After mathml-to-latex, the output may still contain:
//   - Basic Greek Unicode (α, β, π…) that should be \alpha, \beta, \pi…
//   - HTML entities (&nbsp;) from MathML serialization
//   - Invisible Unicode operators (U+2061 Function Application, etc.)
//   - Mathematical Bold Digits or other leftover Unicode

function postProcessLatex(latex: string): string {
  // Replace HTML entities and known wrong ASCII expansions from mathml-to-latex
  const result = latex
    .replace(/&nbsp;/g, '\\,')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\+-/g, '\\mp ')
    .replace(/\\hdots\b/g, '\\cdots')
    .replace(/\\underset\{\\underline\}\{/g, '\\underline{');

  // Replace Unicode characters
  const chars = Array.from(result);
  const out: string[] = [];
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;

    // Invisible operators and zero-width space — remove
    if (cp === 0x200b || cp === 0x2061 || cp === 0x2062 || cp === 0x2063 || cp === 0x2064) continue;
    // Non-breaking space → LaTeX thin space
    if (cp === 0x00a0) {
      out.push('\\,');
      continue;
    }

    // Basic Greek → LaTeX commands
    const greekLower = GREEK_LOWER_LATEX[cp];
    if (greekLower) {
      if (out.length > 0) out.push(' ');
      out.push(greekLower);
      out.push(' ');
      continue;
    }
    const greekUpper = GREEK_UPPER_LATEX[cp];
    if (greekUpper) {
      if (greekUpper.startsWith('\\')) {
        if (out.length > 0) out.push(' ');
        out.push(greekUpper);
        out.push(' ');
      } else {
        out.push(greekUpper);
      }
      continue;
    }

    // Mathematical variant Latin/digits that survived (shouldn't happen often)
    const mapped = normalizeMathCharToUnicode(cp);
    if (mapped !== undefined) {
      out.push(mapped);
      continue;
    }

    // Common math Unicode → LaTeX
    if (cp === 0x2212) {
      out.push('-');
      continue;
    } // minus sign
    if (cp === 0x00b1) {
      out.push('\\pm ');
      continue;
    } // ±
    if (cp === 0x2213) {
      out.push('\\mp ');
      continue;
    } // ∓
    if (cp === 0x00d7) {
      out.push('\\times ');
      continue;
    } // ×
    if (cp === 0x2026) {
      out.push('\\ldots ');
      continue;
    } // …
    if (cp === 0x221e) {
      out.push('\\infty ');
      continue;
    } // ∞
    if (cp === 0x2202) {
      out.push('\\partial ');
      continue;
    } // ∂
    if (cp === 0x2207) {
      out.push('\\nabla ');
      continue;
    } // ∇

    // Catch-all: any Mathematical Alphanumeric Symbol that slipped through
    // (script/fraktur/double-struck etc. we don't special-case) → its base
    // ASCII letter/digit, so KaTeX never receives a lone surrogate.
    const mathAlnum = normalizeMathCharToUnicode(cp);
    if (mathAlnum !== undefined) {
      out.push(mathAlnum);
      continue;
    }
    if (cp >= 0x1d400 && cp <= 0x1d7ff) {
      // Unhandled math-alnum (e.g. script/fraktur): fold to base by block math.
      const base = (cp - 0x1d400) % 52;
      out.push(String.fromCharCode(base < 26 ? 0x41 + base : 0x61 + (base - 26)));
      continue;
    }

    out.push(ch);
  }

  return out.join('').replace(/ {2,}/g, ' ').trim();
}

const MATH_NAMESPACE = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const DRAWING_NAMESPACE = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6})$/;
const ZERO_LINE_THICKNESS_RE = /^0(?:\.0+)?(?:pt|px|em|rem|%)?$/i;

const COLORABLE_EXPR_NODES = new Set([
  'r',
  'f',
  'rad',
  'sSup',
  'sSub',
  'sSubSup',
  'sPre',
  'd',
  'acc',
  'bar',
  'borderBox',
  'groupChr',
  'limUpp',
  'limLow',
  'nary',
]);

const EXPR_CONTAINER_NODES = new Set(['oMath', 'e', 'num', 'den', 'sub', 'sup', 'deg', 'lim']);

const UNDERLINE_BAR_CHARS = new Set(['_', '\u0332', '\u2015', '\u2500']);
const OVERBAR_CHARS = new Set(['\u203e', '\u00af']);

export interface OmmlToLatexOptions {
  /** Base CSS hex color applied to the enclosing element (e.g. `#FFFFFF`). */
  defaultColor?: string;
}

interface XmlLikeNode {
  nodeType: number;
  localName?: string | null;
  tagName?: string;
  textContent: string | null;
  childNodes: ArrayLike<XmlLikeNode>;
  parentNode: XmlLikeNode | null;
  ownerDocument: {
    createElement(name: string): XmlLikeElement;
    createElementNS(ns: string | null, name: string): XmlLikeElement;
  } | null;
  toString(): string;
}

interface XmlLikeElement extends XmlLikeNode {
  outerHTML?: string;
  getAttribute(name: string): string | null;
  hasAttribute?(name: string): boolean;
  setAttribute(name: string, value: string): void;
  appendChild(child: XmlLikeNode): XmlLikeNode;
  replaceChild(newChild: XmlLikeNode, oldChild: XmlLikeNode): XmlLikeNode;
}

class PlaceholderPool {
  private nextCode = 0xe000;
  private readonly used: Set<number>;
  private readonly map = new Map<string, string>();

  constructor(source: string) {
    this.used = new Set<number>();
    for (const ch of source) {
      const cp = ch.codePointAt(0)!;
      if (cp >= 0xe000 && cp <= 0xf8ff) this.used.add(cp);
    }
  }

  alloc(latex: string): string {
    while (this.used.has(this.nextCode) && this.nextCode <= 0xf8ff) {
      this.nextCode++;
    }
    const token = String.fromCharCode(this.nextCode++);
    this.map.set(token, latex);
    return token;
  }

  expand(input: string): string {
    if (this.map.size === 0) return input;
    let out = input;
    for (let pass = 0; pass < 16; pass++) {
      let changed = false;
      for (const [token, replacement] of this.map) {
        if (out.includes(token)) {
          out = out.split(token).join(replacement);
          changed = true;
        }
      }
      if (!changed) break;
    }
    return out;
  }
}

function nodeLocalName(node: XmlLikeNode): string {
  if (node.localName) return node.localName;
  const tag = node.tagName ?? '';
  const idx = tag.indexOf(':');
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function elementChildren(node: XmlLikeNode): XmlLikeElement[] {
  const out: XmlLikeElement[] = [];
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i];
    if (child.nodeType === 1) out.push(child as XmlLikeElement);
  }
  return out;
}

function unwrapSingleMrow(el: XmlLikeElement): XmlLikeElement {
  let cur = el;
  while (nodeLocalName(cur) === 'mrow') {
    const children = elementChildren(cur);
    if (children.length !== 1) break;
    cur = children[0];
  }
  return cur;
}

function serializeXmlElement(el: XmlLikeElement): string {
  return el.outerHTML ?? el.toString();
}

function normalizeHexColor(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const match = HEX_COLOR_RE.exec(color.trim());
  return match ? match[1].toUpperCase() : undefined;
}

function getDirectFillHex(parent: XmlLikeElement): string | undefined {
  for (const child of elementChildren(parent)) {
    if (nodeLocalName(child) !== 'rPr') continue;
    for (const rPrChild of elementChildren(child)) {
      if (nodeLocalName(rPrChild) !== 'solidFill') continue;
      for (const fillChild of elementChildren(rPrChild)) {
        if (nodeLocalName(fillChild) === 'srgbClr') {
          return normalizeHexColor(fillChild.getAttribute('val') ?? undefined);
        }
      }
    }
  }
  return undefined;
}

function runHasVisibleText(runEl: XmlLikeElement): boolean {
  for (const child of elementChildren(runEl)) {
    if (nodeLocalName(child) === 't' && (child.textContent ?? '').length > 0) {
      return true;
    }
  }
  return false;
}

function collectRunColorStats(
  root: XmlLikeElement,
): Map<string, { count: number; minDepth: number }> {
  const stats = new Map<string, { count: number; minDepth: number }>();
  const walk = (el: XmlLikeElement, depth: number) => {
    if (nodeLocalName(el) === 'r' && runHasVisibleText(el)) {
      const hex = getDirectFillHex(el);
      if (hex) {
        const existing = stats.get(hex);
        if (existing) {
          existing.count++;
          if (depth < existing.minDepth) existing.minDepth = depth;
        } else {
          stats.set(hex, { count: 1, minDepth: depth });
        }
      }
    }
    for (const child of elementChildren(el)) walk(child, depth + 1);
  };
  walk(root, 0);
  return stats;
}

function pickDominantHex(
  stats: Map<string, { count: number; minDepth: number }>,
): string | undefined {
  let bestHex: string | undefined;
  let bestCount = -1;
  let bestDepth = Infinity;
  for (const [hex, info] of stats) {
    if (info.count > bestCount || (info.count === bestCount && info.minDepth < bestDepth)) {
      bestHex = hex;
      bestCount = info.count;
      bestDepth = info.minDepth;
    }
  }
  return bestHex;
}

function collectSubtreeColors(el: XmlLikeElement): {
  colors: Set<string>;
  hasUncoloredRun: boolean;
} {
  const colors = new Set<string>();
  let hasUncoloredRun = false;
  const walk = (node: XmlLikeElement) => {
    const name = nodeLocalName(node);
    if (name === 'r') {
      if (runHasVisibleText(node)) {
        const hex = getDirectFillHex(node);
        if (hex) colors.add(hex);
        else hasUncoloredRun = true;
      }
      return;
    }
    if (name === 'ctrlPr') {
      const hex = getDirectFillHex(node);
      if (hex) colors.add(hex);
      return;
    }
    for (const child of elementChildren(node)) walk(child);
  };
  walk(el);
  return { colors, hasUncoloredRun };
}

function extractInlineColors(
  root: XmlLikeElement,
  defaultColor: string | undefined,
  pool: PlaceholderPool,
): void {
  const stats = collectRunColorStats(root);
  if (stats.size === 0) return;

  const baseHex = normalizeHexColor(defaultColor) ?? pickDominantHex(stats);
  if (!baseHex) return;
  if (stats.size === 1 && stats.has(baseHex)) return;

  const doc = root.ownerDocument;
  if (!doc) return;

  const walk = (el: XmlLikeElement) => {
    const inExprContainer = EXPR_CONTAINER_NODES.has(nodeLocalName(el));
    const children = elementChildren(el);
    for (const child of children) {
      if (inExprContainer && COLORABLE_EXPR_NODES.has(nodeLocalName(child))) {
        const info = collectSubtreeColors(child);
        if (!info.hasUncoloredRun && info.colors.size === 1) {
          const [hex] = info.colors;
          if (hex !== baseHex) {
            const subXml = `<m:oMath xmlns:m="${MATH_NAMESPACE}" xmlns:a="${DRAWING_NAMESPACE}">${serializeXmlElement(child)}</m:oMath>`;
            const inner = convertOmmlToLatexInternal(subXml, true);
            if (inner) {
              const token = pool.alloc(`\\textcolor{#${hex}}{${inner}}`);
              const runEl = doc.createElementNS(MATH_NAMESPACE, 'm:r');
              const textEl = doc.createElementNS(MATH_NAMESPACE, 'm:t');
              textEl.textContent = token;
              runEl.appendChild(textEl);
              el.replaceChild(runEl, child);
              continue;
            }
          }
        }
      }
      walk(child);
    }
  };

  walk(root);
}

function isSingleAccentTarget(baseLatex: string, pool: PlaceholderPool): boolean {
  let expanded = pool.expand(baseLatex).trim();
  const colorWrap = /^\\textcolor\{#[0-9a-fA-F]{6}\}\{([\s\S]+)\}$/.exec(expanded);
  if (colorWrap) expanded = colorWrap[1].trim();
  if (!expanded) return true;
  if (Array.from(expanded).length === 1) return true;
  return /^\\[a-zA-Z]+$/.test(expanded);
}

function mapOverAccent(
  accentChar: string,
  baseLatex: string,
  pool: PlaceholderPool,
): string | null {
  const single = isSingleAccentTarget(baseLatex, pool);
  switch (accentChar) {
    case '~':
    case '\u02dc':
    case '\u0303':
      return single ? `\\tilde{${baseLatex}}` : `\\widetilde{${baseLatex}}`;
    case '^':
    case '\u02c6':
    case '\u0302':
      return single ? `\\hat{${baseLatex}}` : `\\widehat{${baseLatex}}`;
    case '\u2192':
    case '\u20d7':
      return single ? `\\vec{${baseLatex}}` : `\\overrightarrow{${baseLatex}}`;
    case '\u2190':
    case '\u20d6':
      return `\\overleftarrow{${baseLatex}}`;
    case '-':
    case '\u00af':
    case '\u203e':
    case '\u0305':
      return single ? `\\bar{${baseLatex}}` : `\\overline{${baseLatex}}`;
    case '\u02d9':
    case '.':
    case '\u0307':
      return `\\dot{${baseLatex}}`;
    case '\u00a8':
    case '\u0308':
      return `\\ddot{${baseLatex}}`;
    case '\u02c7':
    case '\u030c':
      return `\\check{${baseLatex}}`;
    case '\u02d8':
    case '\u0306':
      return `\\breve{${baseLatex}}`;
    default:
      return null;
  }
}

function isSoleChildOfMfenced(el: XmlLikeElement): boolean {
  let cur: XmlLikeElement = el;
  while (cur.parentNode && cur.parentNode.nodeType === 1) {
    const parent = cur.parentNode as XmlLikeElement;
    const parentName = nodeLocalName(parent);
    if (parentName === 'mfenced') return elementChildren(parent).length === 1;
    if (parentName === 'mrow' && elementChildren(parent).length === 1) {
      cur = parent;
      continue;
    }
    return false;
  }
  return false;
}

function convertMathMlFragment(el: XmlLikeElement): string {
  const raw = MathMLToLaTeX.convert(`<math>${serializeXmlElement(el)}</math>`);
  return postProcessLatex(raw);
}

function replaceWithMathMlPlaceholder(
  el: XmlLikeElement,
  latex: string,
  pool: PlaceholderPool,
): void {
  const parent = el.parentNode;
  const doc = el.ownerDocument;
  if (!parent || !doc || parent.nodeType !== 1) return;
  const mi = doc.createElement('mi');
  mi.textContent = pool.alloc(latex);
  (parent as XmlLikeElement).replaceChild(mi, el);
}

function normalizeMathMlDom(root: XmlLikeElement, pool: PlaceholderPool): void {
  // Bottom-up walk so nested constructs (e.g. \underline{\int} inside a matrix
  // or \binom{n}{k} inside an aligned row) are already normalized when their
  // parent converts them.
  const visit = (el: XmlLikeElement) => {
    const name = nodeLocalName(el);

    // Handle parenthesized no-bar fractions (\binom{n}{k}) before descending so
    // the inner <mfrac linethickness="0pt"> doesn't get rewritten to \genfrac first.
    if (name === 'mfenced') {
      const open = el.getAttribute('open');
      const close = el.getAttribute('close');
      const isParens = (open === null || open === '(') && (close === null || close === ')');
      const children = elementChildren(el);
      if (isParens && children.length === 1) {
        const inner = unwrapSingleMrow(children[0]);
        const lt = inner.getAttribute('linethickness');
        if (nodeLocalName(inner) === 'mfrac' && lt && ZERO_LINE_THICKNESS_RE.test(lt.trim())) {
          const fracKids = elementChildren(inner);
          if (fracKids.length === 2) {
            visit(fracKids[0]);
            visit(fracKids[1]);
            const num = convertMathMlFragment(fracKids[0]);
            const den = convertMathMlFragment(fracKids[1]);
            replaceWithMathMlPlaceholder(el, `\\binom{${num}}{${den}}`, pool);
            return;
          }
        }
      }
    }

    for (const child of elementChildren(el)) {
      visit(child);
    }

    if (name === 'mfenced') {
      // mathml-to-latex copies mfenced attributes verbatim after \left/\right.
      // Braces must be escaped or the whole equation fails KaTeX parsing.
      for (const attr of ['open', 'close']) {
        const value = el.getAttribute(attr);
        if (value === '{' || value === '}') el.setAttribute(attr, `\\${value}`);
      }
      return;
    }

    if (name === 'mfrac') {
      const lt = el.getAttribute('linethickness');
      if (lt && ZERO_LINE_THICKNESS_RE.test(lt.trim())) {
        const kids = elementChildren(el);
        if (kids.length === 2) {
          const num = convertMathMlFragment(kids[0]);
          const den = convertMathMlFragment(kids[1]);
          replaceWithMathMlPlaceholder(el, `\\genfrac{}{}{0pt}{}{${num}}{${den}}`, pool);
        }
      }
      return;
    }

    if (name === 'munder') {
      const kids = elementChildren(el);
      if (kids.length === 2) {
        const op = unwrapSingleMrow(kids[1]);
        if (nodeLocalName(op) === 'mo' && UNDERLINE_BAR_CHARS.has((op.textContent ?? '').trim())) {
          const base = convertMathMlFragment(kids[0]);
          replaceWithMathMlPlaceholder(el, `\\underline{${base}}`, pool);
        }
      }
      return;
    }

    if (name === 'mover') {
      const kids = elementChildren(el);
      if (kids.length === 2) {
        const op = unwrapSingleMrow(kids[1]);
        const opText = (op.textContent ?? '').trim();
        const isExplicitAccent = el.getAttribute('accent') === 'true';
        if (nodeLocalName(op) === 'mo' && (isExplicitAccent || OVERBAR_CHARS.has(opText))) {
          const base = convertMathMlFragment(kids[0]);
          const mapped = mapOverAccent(opText, base, pool);
          if (mapped) {
            replaceWithMathMlPlaceholder(el, mapped, pool);
          }
        }
      }
      return;
    }

    if (name === 'mtable' && !isSoleChildOfMfenced(el)) {
      const rows = elementChildren(el).filter((c) => nodeLocalName(c) === 'mtr');
      const maxCols = rows.reduce(
        (max, row) =>
          Math.max(max, elementChildren(row).filter((c) => nodeLocalName(c) === 'mtd').length),
        0,
      );
      if (maxCols > 1 || rows.length > 1) {
        const body = convertMathMlFragment(el);
        const env = maxCols > 1 ? 'aligned' : 'gathered';
        replaceWithMathMlPlaceholder(el, `\\begin{${env}}${body}\\end{${env}}`, pool);
      }
    }
  };

  visit(root);
}

function convertOmmlToLatexInternal(
  ommlXml: string,
  skipColor: boolean,
  defaultColor?: string,
): string {
  const normalized = normalizeOmmlXml(ommlXml);
  const pool = new PlaceholderPool(normalized);
  const parser = new DOMParser();
  const doc = parser.parseFromString(normalized, 'application/xml');

  if (!skipColor && doc.documentElement) {
    extractInlineColors(doc.documentElement as unknown as XmlLikeElement, defaultColor, pool);
  }

  // omml2mathml drops explicitly empty delimiter attributes. Preserve them as
  // LaTeX's invisible delimiter before they can be confused with defaults.
  for (const name of ['begChr', 'endChr']) {
    for (const delimiter of Array.from(doc.getElementsByTagNameNS(MATH_NAMESPACE, name))) {
      const value = delimiter.getAttributeNodeNS(MATH_NAMESPACE, 'val');
      if (value?.value === '') value.value = '.';
    }
  }
  const mathmlNode = omml2mathml(doc);
  if (!mathmlNode) return '';

  normalizeMathMlDom(mathmlNode as unknown as XmlLikeElement, pool);

  const mathmlStr: string = mathmlNode.outerHTML ?? mathmlNode.toString();
  const rawLatex = MathMLToLaTeX.convert(mathmlStr);
  return pool.expand(postProcessLatex(rawLatex));
}

/** Convert a native OOXML equation to LaTeX without a document service. */
export function ommlToLatexJs(ommlXml: string, options?: OmmlToLatexOptions): string {
  try {
    return convertOmmlToLatexInternal(ommlXml, false, options?.defaultColor);
  } catch (err) {
    console.warn('[mathSerializer] OMML→LaTeX conversion failed:', err);
    return '';
  }
}
