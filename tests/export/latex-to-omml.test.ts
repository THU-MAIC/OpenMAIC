import { DOMParser } from 'linkedom';
import { describe, expect, it } from 'vitest';
import type { PPTLatexElement, Slide } from '@openmaic/dsl';
import { exportPptx, latexToOmml } from '@openmaic/exporter/pptx';
import { importPptx } from '@openmaic/importer';

import { mathmlToOmml } from '../../packages/@openmaic/exporter/src/vendor/tex2omml-mathml.js';

function parseSlideMath(xml: string | null) {
  expect(xml).not.toBeNull();
  const doc = new DOMParser().parseFromString(
    `<slide xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${xml}</slide>`,
    'text/xml',
  );
  expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);
  return doc;
}

describe('latexToOmml', () => {
  const styled = ['\\Delta U', '\\Omega', 'Z = R + jX\\ \\Omega', 'Δ U', '\\mathrm{d}x'];

  it('emits no w: elements for upright (styled) runs', () => {
    for (const latex of styled) {
      const omml = latexToOmml(latex, 17);
      expect(omml, latex).not.toBeNull();
      expect(omml, latex).not.toMatch(/<\/?w:/);
      expect(omml, latex).not.toMatch(/xmlns:w=/);
      const prefixes = new Set([...omml!.matchAll(/<(\w+):/g)].map((m) => m[1]));
      expect([...prefixes].sort(), latex).toEqual(['a', 'm']);
    }
  });

  it('gives styled runs the Cambria Math run properties after their m:rPr', () => {
    const omml = latexToOmml('\\Delta U_1', 17)!;
    expect(omml).toContain('<m:sty m:val="p"/>');
    const runs = omml.match(/<m:r>[\s\S]*?<\/m:r>/g) ?? [];
    expect(runs.length).toBeGreaterThan(1);
    for (const run of runs) {
      expect(run).toContain('Cambria Math');
      expect(run).toContain('sz="1700"');
    }
    // schema order inside m:r: m:rPr, a:rPr, m:t
    expect(omml).toMatch(/<m:rPr>[\s\S]*?<\/m:rPr>\s*<a:rPr[\s\S]*?<\/a:rPr>\s*<m:t/);
    expect(omml).not.toMatch(/<a:rPr[\s\S]*?<\/a:rPr>\s*<m:rPr>/);
  });
});

it('escapes delimiter characters in Office Math attributes', () => {
  const math =
    '<math><mrow><mo fence="true">&lt;</mo><mi>x</mi><mo fence="true">"</mo></mrow></math>';
  const { omml } = mathmlToOmml(math);
  expect(omml).toContain('<m:begChr m:val="&lt;"/>');
  expect(omml).toContain('<m:endChr m:val="&quot;"/>');
});

describe('display formulas', () => {
  it('uses the element color except where the formula colors its own runs and fraction bar', () => {
    const xml = latexToOmml('\\textcolor{#ff8800}{\\frac{x}{y}}+z', 20, '#fff')!;
    expect(xml.match(/val="FF8800"/g)).toHaveLength(3);
    expect(xml.match(/val="FFFFFF"/g)).toHaveLength(2);
    expect(xml).not.toContain('data-c');
  });

  it.each(['a\\\\b', '\\begin{gather}a\\\\b\\end{gather}'])('keeps the two rows of %s', (latex) => {
    const xml = latexToOmml(latex)!;
    expect(xml).toContain('<m:eqArr>');
    expect(xml.match(/<m:e>/g)).toHaveLength(2);
  });

  it('aligns columns across rows without wrapping the environment again', () => {
    const xml = latexToOmml('\\begin{align}a&=b\\\\c&=d\\end{align}')!;
    expect(xml.match(/<m:mr>/g)).toHaveLength(2);
    expect(xml).toContain('<m:mcJc m:val="right"/>');
    expect(xml).toContain('<m:mcJc m:val="left"/>');
    expect(xml).not.toContain('<m:eqArr>');
  });

  it('preserves an equation number', () => {
    expect(latexToOmml('x=y\\tag{42}')).toContain('(42)');
  });

  it.each([
    ['align', '\\begin{align}a&=b\\tag{1}\\\\c&=d\\tag{2}\\end{align}', 'm:mr'],
    ['gather', '\\begin{gather}a=b\\tag{1}\\\\c=d\\tag{2}\\end{gather}', 'm:e'],
  ])('keeps each %s equation number at the end of its row', (_, latex, rowName) => {
    const xml = latexToOmml(latex);
    const doc = parseSlideMath(xml);
    const rows = Array.from(doc.getElementsByTagName(rowName));
    expect(rows.map((row) => row.textContent?.replace(/\s/g, ''))).toEqual(['a=b(1)', 'c=d(2)']);
    expect(doc.documentElement.textContent?.replace(/\s/g, '')).toBe('a=b(1)c=d(2)');
  });

  it('keeps a lone tag after the entire equation array', () => {
    const xml = latexToOmml('\\begin{gather}a=b\\\\c=d\\tag{2}\\end{gather}');
    expect(xml).toMatch(/<\/m:eqArr><m:r>.*\(2\)<\/m:t>/);
  });

  it('nests right scripts inside the base of left scripts', () => {
    const doc = parseSlideMath(latexToOmml('\\sideset{_a^b}{_c^d}\\sum'));
    const left = doc.getElementsByTagName('m:sPre')[0];
    const right = left.getElementsByTagName('m:sSubSup')[0];
    expect(
      Array.from(left.children, (child: Element) => [child.tagName, child.textContent]),
    ).toEqual([
      ['m:sub', 'a'],
      ['m:sup', 'b'],
      ['m:e', '∑cd'],
    ]);
    expect(
      Array.from(right.children, (child: Element) => [child.tagName, child.textContent]),
    ).toEqual([
      ['m:e', '∑'],
      ['m:sub', 'c'],
      ['m:sup', 'd'],
    ]);
  });

  it('keeps one-sided scripts in their original forms', () => {
    const left = parseSlideMath(latexToOmml('\\sideset{_a^b}{}\\sum'));
    expect(left.getElementsByTagName('m:sPre')[0].textContent).toBe('ab∑');
    const right = parseSlideMath(latexToOmml('\\sideset{}{_c^d}\\sum'));
    expect(right.getElementsByTagName('m:nary')[0].textContent).toBe('cd');
    expect(right.getElementsByTagName('m:chr')[0].getAttribute('m:val')).toBe('∑');
  });

  it.each([
    ['\\sum^{n} x', 'undOvr'],
    ['\\int\\limits^{b} f(x)', 'undOvr'],
    ['\\sum\\nolimits^{n} x', 'subSup'],
    ['\\int^{b} f(x)', 'subSup'],
  ])('preserves upper limit placement for %s', (latex, placement) => {
    const doc = parseSlideMath(latexToOmml(latex));
    expect(doc.getElementsByTagName('m:limLoc')[0].getAttribute('m:val')).toBe(placement);
  });

  it('keeps a bar accent on the sum instead of making it an upper limit', () => {
    const doc = parseSlideMath(latexToOmml('\\bar{\\sum}'));
    expect(doc.getElementsByTagName('m:acc')[0].textContent).toBe('∑');
    expect(doc.getElementsByTagName('m:nary')).toHaveLength(0);
  });

  it('keeps the underline below the integral', () => {
    const doc = parseSlideMath(latexToOmml('\\underline{\\int}'));
    const bar = doc.getElementsByTagName('m:bar')[0];
    expect(bar.getElementsByTagName('m:pos')[0].getAttribute('m:val')).toBe('bot');
    expect(bar.getElementsByTagName('m:chr')[0].getAttribute('m:val')).toBe('∫');
  });

  it.each([
    ['mover', 'accent', 'top'],
    ['munder', 'accentunder', 'bot'],
  ])('respects explicit %s accents on large operators', (element, attribute, position) => {
    const { omml } = mathmlToOmml(
      `<math><${element} ${attribute}="true"><mo>∑</mo><mo>‾</mo></${element}></math>`,
    );
    expect(omml).toContain(`<m:barPr><m:pos m:val="${position}"/></m:barPr>`);
    expect(omml).not.toContain('<m:nary>');
  });

  it('keeps explicit side subscripts distinct from limits below a function', () => {
    const side = parseSlideMath(latexToOmml('\\lim\\nolimits_{x\\to0} f(x)'));
    expect(side.getElementsByTagName('m:sSub')[0].textContent).toBe('limx→0');
    expect(side.getElementsByTagName('m:limLow')).toHaveLength(0);
    const below = parseSlideMath(latexToOmml('\\lim_{x\\to0} f(x)'));
    expect(below.getElementsByTagName('m:limLow')[0].textContent).toBe('limx→0');
  });

  it('places overset labels above the base and retains operator limits', () => {
    expect(latexToOmml('\\overset{a}{b}')).toMatch(/<m:limUpp>.*>b<.*<m:lim>.*>a</);
    expect(latexToOmml('\\underset{\\theta}{\\operatorname{argmin}}')).toMatch(
      /<m:limLow>.*>argmin<.*<m:lim>.*>θ</,
    );
  });

  it.each(['\\frac{1}', 'x^', '\\unknownCommand', ''])('requests fallback for %j', (latex) => {
    expect(latexToOmml(latex)).toBeNull();
  });

  it('bounds the input and both MathML and OMML nesting', () => {
    expect(latexToOmml('x'.padEnd(16_384))).toContain('<m:oMath>');
    expect(latexToOmml('x'.padEnd(16_385))).toBeNull();
    expect(latexToOmml('\\sqrt{'.repeat(70) + 'x' + '}'.repeat(70))).toBeNull();
    expect(latexToOmml('\\sum '.repeat(40) + 'x')).toBeNull();
  });
});

describe('PPTX formula export -> import round-trip', () => {
  it('round-trips aligned equations, accents, binomials, underbars, and dark-slide inline colors cleanly', async () => {
    const lightFormulas = [
      String.raw`\binom{n}{k} = \frac{n!}{k!(n-k)!}`,
      String.raw`\begin{align}a&=b\tag{1}\\c&=d\tag{2}\end{align}`,
      String.raw`\begin{aligned} a &= b & c &= d \\ e &= f & g &= h \end{aligned}`,
      String.raw`\begin{aligned} \text{Sum} &= (x+1)^2 \\ &= x^2+2x+1 \end{aligned}`,
      String.raw`\underline{\int}`,
      String.raw`\hat{x},\ \bar{x},\ \tilde{x},\ \dot{x},\ \ddot{x},\ \vec{x},\ \check{x},\ \breve{x}`,
      String.raw`\overrightarrow{AB}+\overrightarrow{BC}=\overrightarrow{AC}, \quad \widehat{ABC},\ \widetilde{xyz}`,
      String.raw`\overbrace{1+2+\cdots+n}^{n\text{ terms}} = \underbrace{\frac{n(n+1)}{2}}_{\text{Gauss}}`,
    ];

    const darkFormulas: Array<{ latex: string; color: string }> = [
      { latex: String.raw`\textcolor{#FF8800}{\frac{x}{y}} + z`, color: '#FFFFFF' },
      {
        latex: String.raw`\nabla\times\textcolor{#38BDF8}{\mathbf{E}} = -\frac{\partial\textcolor{#FB7185}{\mathbf{B}}}{\partial t}`,
        color: '#FDE047',
      },
      {
        latex: String.raw`\textcolor{#F472B6}{e^{i\pi}} + \textcolor{#4ADE80}{1} = \textcolor{#FACC15}{0}, \quad \sum_{n=1}^{\infty}\frac{1}{n^2}=\frac{\pi^2}{6}`,
        color: '#F8FAFC',
      },
      {
        latex: String.raw`\begin{aligned}\textcolor{#38BDF8}{y} &= mx + b \\ \textcolor{#FB7185}{z} &= nx + c\end{aligned}`,
        color: '#FCD34D',
      },
    ];

    const makeSlide = (
      id: string,
      bg: string,
      fontColor: string,
      items: Array<{ latex: string; color: string }>,
    ): Slide => ({
      id,
      viewportSize: 960,
      viewportRatio: 0.5625,
      background: { type: 'solid', color: bg },
      theme: {
        backgroundColor: bg,
        themeColors: ['#2563EB'],
        fontColor,
        fontName: 'Arial',
      },
      elements: items.map((item, idx) => ({
        id: `${id}-f-${idx}`,
        type: 'latex' as const,
        latex: item.latex,
        html: '',
        path: '',
        strokeWidth: 2,
        viewBox: [300, 64] as [number, number],
        left: 40,
        top: 20 + idx * 60,
        width: 400,
        height: 64,
        rotate: 0,
        align: 'left' as const,
        color: item.color,
        fixedRatio: true,
      })),
    });

    const slides: Slide[] = [
      makeSlide(
        'light',
        '#FFFFFF',
        '#0F172A',
        lightFormulas.map((latex) => ({ latex, color: '#111827' })),
      ),
      makeSlide('dark', '#0F172A', '#F8FAFC', darkFormulas),
    ];

    const blob = await exportPptx(slides);
    const warnings: Array<{ code: string; message: string }> = [];
    const imported = await importPptx(await blob.arrayBuffer(), {
      onWarning: (warning) => warnings.push(warning),
    });

    expect(warnings.filter((w) => w.code === 'formula-fallback-image')).toHaveLength(0);

    const lightImported = imported[0].elements.filter(
      (el): el is PPTLatexElement => el.type === 'latex',
    );
    expect(lightImported).toHaveLength(lightFormulas.length);
    expect(lightImported[0].latex).toContain('\\binom{n}{k}');
    expect(lightImported[1].latex).toContain('\\begin{aligned}');
    expect(lightImported[4].latex).toContain('\\underline{');
    expect(lightImported[5].latex).toContain('\\tilde{x}');
    expect(lightImported[5].latex).not.toContain('\\sim');
    expect(lightImported[6].latex).toContain('\\widetilde{x y z}');
    expect(lightImported[7].latex).toContain('\\cdots');
    expect(lightImported[7].latex).not.toContain('\\hdots');

    const darkImported = imported[1].elements.filter(
      (el): el is PPTLatexElement => el.type === 'latex',
    );
    expect(darkImported).toHaveLength(darkFormulas.length);
    expect(darkImported.map((el) => el.color)).toEqual([
      '#FFFFFF',
      '#FDE047',
      '#F8FAFC',
      '#FCD34D',
    ]);
    expect(darkImported[0].latex).toContain('\\textcolor{#FF8800}');
    expect(darkImported[1].latex).toContain('\\textcolor{#38BDF8}');
    expect(darkImported[1].latex).toContain('\\textcolor{#FB7185}');
    expect(darkImported[3].latex).toContain('\\begin{aligned}');
  });
});
