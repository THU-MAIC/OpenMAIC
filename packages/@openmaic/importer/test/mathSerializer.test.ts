import { describe, it, expect } from 'vitest';
import katex from 'katex';
import { safeKatexOptions } from '@openmaic/dsl';
import { ommlToLatexJs } from '../src/utils/ommlToLatex';
import { uniformMathColorNode } from '../src/model/nodes/MathNode';
import { parseXml } from '../src/parser/XmlParser';

const M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const omath = (inner: string) => `<m:oMath ${M} ${A}>${inner}</m:oMath>`;

/**
 * Regression tests for the conversion of OMML to LaTeX.
 *
 * - Basic structures such as fractions become the right LaTeX commands.
 * - ∂ (U+2202) and ∇ (U+2207) lie outside the range in which Greek letters are
 *   normalized. They become \partial and \nabla; left as they are, KaTeX
 *   rejects them and shows the source in red.
 */
describe('ommlToLatexJs', () => {
  it('converts a fraction m:f → \\frac{a}{b}', () => {
    const latex = ommlToLatexJs(
      omath(
        '<m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f>',
      ),
    );
    expect(latex).toBe('\\frac{a}{b}');
  });

  it('∂ (U+2202) → \\partial, without the original character', () => {
    const latex = ommlToLatexJs(omath('<m:r><m:t>\u2202</m:t></m:r>'));
    expect(latex).toContain('\\partial');
    expect(latex).not.toContain('\u2202');
  });

  it('∇ (U+2207) → \\nabla, without the original character', () => {
    const latex = ommlToLatexJs(omath('<m:r><m:t>\u2207</m:t></m:r>'));
    expect(latex).toContain('\\nabla');
    expect(latex).not.toContain('\u2207');
  });
});

describe('OMML equation delimiters', () => {
  const run = (text: string) => `<m:r><m:t>${text}</m:t></m:r>`;
  const power = (base: string, exponent: string) =>
    `<m:sSup><m:e><m:d><m:e>${run(base)}</m:e></m:d></m:e><m:sup>${run(exponent)}</m:sup></m:sSup>`;

  it('preserves a two-row system with a left brace, invisible right delimiter and powers', () => {
    const rows = [
      `${run('X')}${power('1.02', '40')}${run('+Y')}${power('1.03', '20')}${run('=1000')}`,
      `${run('X')}${power('1.02', '20')}${run('=2Y')}${power('1.03', '10')}`,
    ];
    const latex = ommlToLatexJs(
      omath(
        `<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr><m:e><m:eqArr>${rows.map((row) => `<m:e>${row}</m:e>`).join('')}</m:eqArr></m:e></m:d>`,
      ),
    );
    expect(() => katex.renderToString(latex, { throwOnError: true })).not.toThrow();
    expect(latex).toContain('\\left\\{');
    expect(latex).toContain('\\right.');
    expect(latex).toContain('\\\\');
    expect(latex).toContain('^{40}');
    expect(latex).toContain('^{10}');
  });

  it.each([
    ['{', '}', '\\left\\{', '\\right\\}'],
    ['', '}', '\\left.', '\\right\\}'],
    ['[', '', '\\left[', '\\right.'],
  ])('preserves explicit delimiters %s / %s', (open, close, left, right) => {
    const latex = ommlToLatexJs(
      omath(
        `<m:d><m:dPr><m:begChr m:val="${open}"/><m:endChr m:val="${close}"/></m:dPr><m:e>${run('x')}</m:e></m:d>`,
      ),
    );
    expect(() => katex.renderToString(latex, { throwOnError: true })).not.toThrow();
    expect(latex).toContain(left);
    expect(latex).toContain(right);
  });
});

describe('OMML round-trip constructs and colors', () => {
  const coloredRun = (text: string, hex: string, upright = false) =>
    `<m:r>${upright ? '<m:rPr><m:sty m:val="p"/></m:rPr>' : ''}<a:rPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill></a:rPr><m:t>${text}</m:t></m:r>`;

  it('wraps bare multi-column matrices in aligned and bare equation arrays in gathered', () => {
    const aligned = ommlToLatexJs(
      omath(
        '<m:m><m:mr><m:e><m:r><m:t>a</m:t></m:r></m:e><m:e><m:r><m:t>=b</m:t></m:r></m:e></m:mr>' +
          '<m:mr><m:e><m:r><m:t>c</m:t></m:r></m:e><m:e><m:r><m:t>=d</m:t></m:r></m:e></m:mr></m:m>',
      ),
    );
    expect(aligned).toContain('\\begin{aligned}');
    expect(aligned).toContain('\\end{aligned}');
    expect(() =>
      katex.renderToString(aligned, safeKatexOptions({ throwOnError: true, displayMode: true })),
    ).not.toThrow();

    const gathered = ommlToLatexJs(
      omath(
        '<m:eqArr><m:e><m:r><m:t>a=b</m:t></m:r></m:e><m:e><m:r><m:t>c=d</m:t></m:r></m:e></m:eqArr>',
      ),
    );
    expect(gathered).toContain('\\begin{gathered}');
    expect(gathered).toContain('\\end{gathered}');
    expect(() =>
      katex.renderToString(gathered, safeKatexOptions({ throwOnError: true, displayMode: true })),
    ).not.toThrow();
  });

  it('converts bottom bars to \\underline and \\hdots to \\cdots', () => {
    const underlined = ommlToLatexJs(
      omath(
        '<m:bar><m:barPr><m:pos m:val="bot"/></m:barPr><m:e><m:nary><m:naryPr><m:chr m:val="∫"/></m:naryPr><m:sub/><m:sup/><m:e/></m:nary></m:e></m:bar>',
      ),
    );
    expect(underlined).toContain('\\underline{');
    expect(underlined).not.toContain('\\underset{\\underline}');
    expect(() =>
      katex.renderToString(underlined, safeKatexOptions({ throwOnError: true, displayMode: true })),
    ).not.toThrow();

    const ellipsis = ommlToLatexJs(omath('<m:r><m:t>1+2+\u22ef+n</m:t></m:r>'));
    expect(ellipsis).toContain('\\cdots');
    expect(ellipsis).not.toContain('\\hdots');
    expect(() =>
      katex.renderToString(ellipsis, safeKatexOptions({ throwOnError: true, displayMode: true })),
    ).not.toThrow();
  });

  it('converts parenthesized no-bar fractions to \\binom and accents to native commands', () => {
    const binom = ommlToLatexJs(
      omath(
        '<m:d><m:dPr><m:begChr m:val="("/><m:endChr m:val=")"/></m:dPr><m:e>' +
          '<m:f><m:fPr><m:type m:val="noBar"/></m:fPr><m:num><m:r><m:t>n</m:t></m:r></m:num><m:den><m:r><m:t>k</m:t></m:r></m:den></m:f>' +
          '</m:e></m:d>',
      ),
    );
    expect(binom).toBe('\\binom{n}{k}');

    const accents = ommlToLatexJs(
      omath(
        '<m:acc><m:accPr><m:chr m:val="\u0303"/></m:accPr><m:e><m:r><m:t>x</m:t></m:r></m:e></m:acc>' +
          '<m:r><m:t>,</m:t></m:r>' +
          '<m:acc><m:accPr><m:chr m:val="\u0303"/></m:accPr><m:e><m:r><m:t>xyz</m:t></m:r></m:e></m:acc>',
      ),
    );
    expect(accents).toContain('\\tilde{x}');
    expect(accents).toContain('\\widetilde{x y z}');
    expect(accents).not.toContain('\\sim');
    expect(() =>
      katex.renderToString(accents, safeKatexOptions({ throwOnError: true, displayMode: true })),
    ).not.toThrow();
  });

  it('resolves base color past m:rPr and preserves inline \\textcolor overrides', () => {
    const xml = omath(
      `<m:f><m:fPr><m:ctrlPr><a:rPr><a:solidFill><a:srgbClr val="FF8800"/></a:solidFill></a:rPr></m:ctrlPr></m:fPr>` +
        `<m:num>${coloredRun('x', 'FF8800')}</m:num><m:den>${coloredRun('y', 'FF8800')}</m:den></m:f>` +
        `${coloredRun('+', 'FFFFFF', true)}${coloredRun('z', 'FFFFFF')}`,
    );
    const parsed = parseXml(xml);
    const baseNode = uniformMathColorNode(parsed);
    expect(baseNode?.attr('val')).toBe('FFFFFF');

    const latex = ommlToLatexJs(xml, { defaultColor: '#FFFFFF' });
    expect(latex).toBe('\\textcolor{#FF8800}{\\frac{x}{y}} + z');
    expect(() =>
      katex.renderToString(latex, safeKatexOptions({ throwOnError: true, displayMode: true })),
    ).not.toThrow();
  });
});
