import { describe, it, expect } from 'vitest';
import katex from 'katex';
import { ommlToLatexJs } from '../src/utils/ommlToLatex';

const M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const omath = (inner: string) => `<m:oMath ${M}>${inner}</m:oMath>`;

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
