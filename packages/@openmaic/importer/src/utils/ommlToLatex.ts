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
    .replace(/\+-/g, '\\mp ');

  // Replace Unicode characters
  const chars = Array.from(result);
  const out: string[] = [];
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;

    // Invisible operators — remove
    if (cp === 0x2061 || cp === 0x2062 || cp === 0x2063 || cp === 0x2064) continue;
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

/** Convert a native OOXML equation to LaTeX without a document service. */
export function ommlToLatexJs(ommlXml: string): string {
  try {
    const normalized = normalizeOmmlXml(ommlXml);
    const parser = new DOMParser();
    const doc = parser.parseFromString(normalized, 'application/xml');
    // omml2mathml drops explicitly empty delimiter attributes. Preserve them as
    // LaTeX's invisible delimiter before they can be confused with defaults.
    const mathNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
    for (const name of ['begChr', 'endChr']) {
      for (const delimiter of Array.from(doc.getElementsByTagNameNS(mathNamespace, name))) {
        const value = delimiter.getAttributeNodeNS(mathNamespace, 'val');
        if (value?.value === '') value.value = '.';
      }
    }
    const mathmlNode = omml2mathml(doc);
    if (!mathmlNode) return '';
    // mathml-to-latex copies mfenced attributes verbatim after \left/\right.
    // Braces must be escaped or the whole equation fails KaTeX parsing.
    for (const fence of Array.from(mathmlNode.getElementsByTagName('mfenced')) as Element[]) {
      for (const name of ['open', 'close']) {
        const value = fence.getAttribute(name);
        if (value === '{' || value === '}') fence.setAttribute(name, `\\${value}`);
      }
    }
    const mathmlStr: string = mathmlNode.outerHTML ?? mathmlNode.toString();
    const rawLatex = MathMLToLaTeX.convert(mathmlStr);
    return postProcessLatex(rawLatex);
  } catch (err) {
    console.warn('[mathSerializer] OMML→LaTeX conversion failed:', err);
    return '';
  }
}
