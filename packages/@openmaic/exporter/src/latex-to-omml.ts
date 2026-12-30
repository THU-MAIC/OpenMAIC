import temml from 'temml';
import tinycolor from 'tinycolor2';
import { safeKatexOptions } from '@openmaic/dsl';
import { mathmlToOmml } from './vendor/tex2omml-mathml.js';

const MAX_LATEX_LENGTH = 16_384;
const MAX_XML_DEPTH = 64;

// In display mode Temml emits an empty operator for a bare line break.
// Leave row separators inside matrices and other environments alone.
function wrapLines(latex: string): string {
  let environments = 0;
  let braces = 0;
  for (const [token] of latex.matchAll(/\\begin\b|\\end\b|\\\\|\\[{}]|[{}]/g)) {
    if (token === '\\begin') environments++;
    else if (token === '\\end') environments--;
    else if (token === '{') braces++;
    else if (token === '}') braces--;
    else if (token === '\\\\' && !environments && !braces) {
      return `\\begin{gathered}${latex}\\end{gathered}`;
    }
  }
  return latex;
}

// Both serializers escape angle brackets in text and attributes. Check both
// stages because a flat sequence of sums becomes nested n-ary expressions.
function tooDeep(xml: string): boolean {
  let depth = 0;
  for (const [tag] of xml.matchAll(/<[^>]+>/g)) {
    if (tag.startsWith('</')) depth--;
    else {
      if (++depth > MAX_XML_DEPTH) return true;
      if (tag.endsWith('/>')) depth--;
    }
  }
  return false;
}

function slideMath(omml: string, fontSize?: number, color?: string): string {
  const size = fontSize ? ` sz="${Math.round(fontSize * 100)}"` : '';
  const parsed = tinycolor(color);
  const defaultColor = parsed.isValid() ? parsed.toHex().toUpperCase() : undefined;

  function runProperties(hex = defaultColor, style = 'i'): string {
    const fill = hex ? `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>` : '';
    return (
      `<a:rPr lang="en-US"${size} b="${Number(style.startsWith('b'))}" i="${Number(style.endsWith('i'))}">` +
      fill +
      '<a:latin typeface="Cambria Math" panose="02040503050406030204" charset="0"/>' +
      '<a:cs typeface="Cambria Math" panose="02040503050406030204" charset="0"/>' +
      '</a:rPr>'
    );
  }

  // Consume the converter's temporary color attributes and keep schema order
  // inside runs (m:rPr, a:rPr, m:t). Controls style fraction bars and radicals.
  return omml
    .replace(/<m:r(?: data-c="([0-9A-F]{6})")?>(<m:rPr>.*?<\/m:rPr>)?/g, (_, hex, props = '') => {
      const style = props.match(/<m:sty m:val="(\w+)"/)?.[1];
      return `<m:r>${props}${runProperties(hex, style)}`;
    })
    .replace(
      /<m:ctrlPr(?: data-c="([0-9A-F]{6})")?\/>/g,
      (_, hex) => `<m:ctrlPr>${runProperties(hex)}</m:ctrlPr>`,
    );
}

/** Convert a display formula to editable slide math, or request the SVG fallback. */
export function latexToOmml(latex: string, fontSize?: number, color?: string): string | null {
  if (!latex || latex.length > MAX_LATEX_LENGTH) return null;
  try {
    const mathml = temml.renderToString(
      wrapLines(latex),
      safeKatexOptions({
        displayMode: true,
        throwOnError: true,
        // Temml otherwise treats overset on a non-operator as a superscript.
        macros: { '\\overset': '\\mathop{#2}\\limits^{#1}' },
      }),
    );
    if (tooDeep(mathml)) return null;
    const { omml } = mathmlToOmml(mathml);
    if (!omml || omml === '<m:oMath></m:oMath>') return null;
    const result = slideMath(omml, fontSize, color);
    return tooDeep(result) ? null : result;
  } catch {
    return null;
  }
}
