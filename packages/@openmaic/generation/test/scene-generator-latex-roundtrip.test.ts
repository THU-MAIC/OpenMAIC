import { describe, expect, it } from 'vitest';
import type {
  AICallFn,
  GeneratedSlideContent,
  GeneratedSlideData,
  SceneContentFailure,
} from '@openmaic/generation';
import { generateSceneContent } from '@openmaic/generation';
import { slideOutline } from './scene-fixtures.js';

// Every case here goes through the real generator twice: once to generate a
// slide from a fixed model response, then again in edit mode with the result as
// the baseline, where the model hands back exactly the formulas it was shown.
// The rendered KaTeX HTML is compared, so a changed symbol counts as a failure,
// not only a red error.

type Element = GeneratedSlideData['elements'][number] & {
  latex?: string;
  html?: string;
  content?: string;
};

const TEXT_ELEMENT = String.raw`{"id":"text_1","type":"text","left":100,"top":300,"width":500,"height":60,"content":"<p>Unit:\tm/s \u2014 keep \\frac as text</p>","defaultFontName":"","defaultColor":"#333333"}`;

/** A model response with one formula whose JSON source is `latexSource`, verbatim. */
function slideResponse(latexSource: string): string {
  return `{"background":{"type":"solid","color":"#ffffff"},"elements":[{"id":"latex_1","type":"latex","left":100,"top":100,"width":300,"height":100,"latex":"${latexSource}"},${TEXT_ELEMENT}]}`;
}

async function generate(response: string) {
  const failures: SceneContentFailure[] = [];
  const aiCall: AICallFn = async () => response;
  const content = await generateSceneContent(slideOutline(), aiCall, {
    onFailure: (failure) => failures.push(failure),
  });
  return { content: content as GeneratedSlideContent | null, failures };
}

/** Edit `baseline` with a model that changes only the background and returns its formulas as shown. */
async function editBackgroundOnly(baseline: GeneratedSlideContent) {
  const failures: SceneContentFailure[] = [];
  let shown: { elements: Element[] } | undefined;
  const aiCall: AICallFn = async (_system, user) => {
    const json = user.split('as the editing baseline:\n')[1]!.split('\n')[0]!;
    shown = JSON.parse(json);
    return JSON.stringify({ ...shown, background: { type: 'solid', color: '#f5f5f5' } });
  };
  const content = await generateSceneContent(slideOutline(), aiCall, {
    editDirective: 'Change the slide background only. Keep every formula as it is.',
    baselineContent: baseline,
    onFailure: (failure) => failures.push(failure),
  });
  return { content: content as GeneratedSlideContent | null, failures, shown: shown! };
}

const formula = (content: GeneratedSlideContent | null) =>
  content?.elements.find((element) => element.type === 'latex') as unknown as Element;
// The generator assigns fresh element ids on every call; compare everything else.
const text = (content: GeneratedSlideContent | null) => {
  const { id: _id, ...rest } = content?.elements.find(
    (element) => element.type === 'text',
  ) as unknown as Element;
  return rest;
};

function expectCleanRender(element: Element) {
  expect(element.html).toBeTruthy();
  expect(element.html).not.toContain('katex-error');
  expect(element.html).not.toContain('#cc0000');
}

describe('LaTeX formulas survive generate -> edit -> re-render', () => {
  // JSON source of the "latex" value as the model wrote it.
  const accepted: Array<[string, string]> = [
    ['a newline followed by a variable', String.raw`a +\nb`],
    ['a tab followed by an equals sign', String.raw`x\n+ y\t= z`],
    ['a tab followed by punctuation', String.raw`f(x)\t, g(x)`],
    ['a tab followed by a variable', String.raw`a +\tx`],
    ['a Windows line break', String.raw`a\r\n+ b`],
    [
      'correctly escaped fraction, times and Greek letters',
      String.raw`\\frac{1}{2} \\times \\beta + \\rho \\nu`,
    ],
    ['a multi-line aligned formula', String.raw`\\begin{aligned}a&=1\\\\\nb&=2\\end{aligned}`],
    ['a matrix split across lines', String.raw`\\begin{pmatrix}a & b\\\\\nc & d\\end{pmatrix}`],
    ['adjacent Unicode escapes', String.raw`\u03c0\u00b2 r`],
  ];

  it.each(accepted)(
    'keeps %s on the first try and unchanged after an edit',
    async (_name, source) => {
      const first = await generate(slideResponse(source));
      expect(first.failures).toEqual([]);
      expect(first.content).not.toBeNull();
      const before = formula(first.content);
      expectCleanRender(before);

      const second = await editBackgroundOnly(first.content!);
      expect(second.failures).toEqual([]);
      const after = formula(second.content);
      expect(after.latex).toBe(before.latex);
      expect(after.html).toBe(before.html);
      expect(second.content!.background).toEqual({ type: 'solid', color: '#f5f5f5' });
      // Fields outside formulas pass through the edit untouched.
      expect(text(second.content)).toEqual(text(first.content));
    },
  );

  it('ignores a reasoning preamble that contains a malformed formula', async () => {
    const response = `<think>Draft: {"latex":"\\frac{1}{2}"}</think>\n${slideResponse(String.raw`\\frac{1}{2}`)}`;
    const first = await generate(response);
    expect(first.failures).toEqual([]);
    expect(formula(first.content).latex).toBe('\\frac{1}{2}');
  });

  const rejected: Array<[string, string]> = [
    ['\\nu', String.raw`\nu_i`],
    ['\\nabla', String.raw`\nabla f`],
    ['\\neq', String.raw`a \neq b`],
    ['\\times', String.raw`a \times b`],
    ['\\theta', String.raw`\theta`],
    ['\\tau', String.raw`\tau`],
    ['\\text', String.raw`\text{m/s}`],
    ['\\rho', String.raw`\rho g`],
    ['\\rangle', String.raw`x\rangle`],
    ['\\frac', String.raw`\frac{1}{2}`],
    ['\\beta', String.raw`\beta`],
    ['\\alpha', String.raw`\alpha`],
    ['\\{', String.raw`\{x\}`],
  ];

  it.each(rejected)('rejects a single-backslash %s', async (command, source) => {
    const first = await generate(slideResponse(source));
    expect(first.content).toBeNull();
    expect(first.failures).toEqual([
      { code: 'invalid-model-output', message: expect.stringContaining(command) },
    ]);
  });
});

describe('edit baseline restores formulas stored before the fix', () => {
  const legacy = (latex: string): GeneratedSlideContent => ({
    background: { type: 'solid', color: '#ffffff' },
    elements: [
      {
        id: 'latex_1',
        type: 'latex',
        left: 100,
        top: 100,
        width: 300,
        height: 100,
        latex,
      } as never,
      {
        id: 'text_1',
        type: 'text',
        left: 100,
        top: 300,
        width: 500,
        height: 60,
        content: '<p>Tab\there \u000c kept</p>',
        defaultFontName: '',
        defaultColor: '#333333',
      } as never,
    ],
    remark: '',
  });

  const restored: Array<[string, string, string]> = [
    ['\\frac', '\u000crac{1}{2}', '\\frac{1}{2}'],
    ['\\times', 'a \u0009imes b', 'a \\times b'],
    ['\\beta', '\u0008eta', '\\beta'],
    ['\\rho', '\u000dho g S x', '\\rho g S x'],
    ['\\r{a}', 'x + \u000d{a}', 'x + \\r{a}'],
    [
      'commands next to a real tab',
      'x\t= \u0009heta + \u000crac{1}{2}',
      'x\t= \\theta + \\frac{1}{2}',
    ],
  ];

  it.each(restored)('restores %s and renders it after an edit', async (_name, stored, expected) => {
    const baseline = legacy(stored);
    const snapshot = structuredClone(baseline);

    const edited = await editBackgroundOnly(baseline);
    expect(edited.failures).toEqual([]);
    expect(formula(edited.content).latex).toBe(expected);
    expectCleanRender(formula(edited.content));

    // Rendered the same as a slide generated from the correct formula.
    const reference = await generate(slideResponse(JSON.stringify(expected).slice(1, -1)));
    expect(formula(edited.content).html).toBe(formula(reference.content).html);

    // Only the formula shown to the model changes; nothing else is rewritten.
    expect(baseline).toEqual(snapshot);
    expect(edited.shown.elements[1]).toEqual(baseline.elements[1]);
  });

  it('keeps tabs and carriage returns that do not start a LaTeX command', async () => {
    const edited = await editBackgroundOnly(legacy('x\t= z,\ta\r\n+ b'));
    expect(formula(edited.content).latex).toBe('x\t= z,\ta\r\n+ b');
  });

  it('leaves a newline alone even when a command name follows it', async () => {
    const shown = (await editBackgroundOnly(legacy('a\nu'))).shown;
    expect(shown.elements[0]!.latex).toBe('a\nu');
  });
});
