import { describe, it, expect, vi } from 'vitest';
import { createDefaultSlide, createDefaultTextElement } from '@/lib/edit/slide-edit-elements';
import { prepareLayout, resolveLayout, layoutKey } from '@/lib/edit/slide-text-layout';
import type { PPTShapeElement, PPTTextElement, Slide } from '@openmaic/dsl';

const text = { ...createDefaultTextElement('a'), autoHeight: true as const };
const slide: Slide = { ...createDefaultSlide('s'), elements: [text] };
const signal = new AbortController().signal;
const env = 'test-v1';
const result = (naturalHeight: number) =>
  new Map([['a', { naturalHeight, left: 0, top: 0, right: 0, bottom: 0 }]]);
describe('classroom write-time text geometry', () => {
  it('keeps the same measured height and key without Web Crypto on HTTP', async () => {
    const measure = async () => result(182);
    const expected = await resolveLayout(slide, new Set(['a']), signal, env, measure);
    expect(expected?.elements[0]).toMatchObject({
      height: 182,
      textOverflow: { key: expect.stringMatching(/^v1:[a-f0-9]{64}$/) },
    });
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    try {
      expect(await resolveLayout(slide, new Set(['a']), signal, env, measure)).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([182, 47])('verifies candidate %i once against sanitized content', async (h) => {
    const measure = vi.fn(async () => result(h));
    const source = { ...slide, elements: [{ ...text, content: '<p onclick="unsafe()">Hi</p>' }] };
    const measured = await resolveLayout(source, new Set(['a']), signal, env, measure);
    expect(measure).toHaveBeenCalledTimes(2);
    expect(measure).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        elements: [expect.objectContaining({ content: '<p>Hi</p>', height: h })],
      }),
      expect.any(Set),
      signal,
    );
    expect(measured?.elements[0]).toMatchObject({
      height: h,
      width: text.width,
      top: text.top,
      left: text.left,
      textOverflow: { bottom: 0 },
    });
    expect(source.elements[0].height).toBe(text.height);
  });
  it('drops unstable or aborted candidates without retrying', async () => {
    const measure = vi.fn().mockResolvedValueOnce(result(182)).mockResolvedValueOnce(result(184));
    expect(await resolveLayout(slide, new Set(['a']), signal, env, measure)).toBeUndefined();
    expect(measure).toHaveBeenCalledTimes(2);
    const ctrl = new AbortController();
    expect(
      await resolveLayout(slide, new Set(['a']), ctrl.signal, env, async () => {
        ctrl.abort();
        return result(111);
      }),
    ).toBeUndefined();
  });
  it.each([{ groupId: 'g' }, { vertical: true }, { rotate: 30 }] as const)(
    'freezes invalidated permission %j',
    (patch) => {
      const prepared = prepareLayout(slide, { ...slide, elements: [{ ...text, ...patch }] }, []);
      expect(prepared.slide.elements[0]).not.toHaveProperty('autoHeight');
      expect(prepared.slide.elements[0]).toMatchObject({ height: text.height });
    },
  );
  it('keeps a fixed box and distinguishes unknown, trusted and stale records', async () => {
    const fixed = { ...text, autoHeight: undefined };
    const measured = await resolveLayout(
      { ...slide, elements: [fixed] },
      new Set(['a']),
      signal,
      env,
      async () => result(200),
    );
    const el = measured!.elements[0] as PPTTextElement;
    expect(el.height).toBe(fixed.height);
    const key = el.textOverflow!.key;
    expect(await layoutKey(slide, el, 'other')).not.toBe(key);
    expect(await layoutKey(slide, { ...el, left: 12 }, env)).toBe(key);
    for (const patch of [
      { width: 25 },
      { height: 10 },
      { content: 'changed' },
      { lineHeight: 2 },
      { defaultFontName: 'Other' },
    ]) {
      expect(await layoutKey(slide, { ...el, ...patch }, env)).not.toBe(key);
    }
    expect(
      await layoutKey({ ...slide, theme: { ...slide.theme, fontName: 'Other' } }, el, env),
    ).not.toBe(key);
  });
  it('keeps shape geometry and records local overflow', async () => {
    const shape: PPTShapeElement = {
      type: 'shape',
      id: 'a',
      width: 100,
      height: 100,
      top: 0,
      left: 0,
      rotate: 90,
      viewBox: [100, 100],
      path: 'M0 0 L100 0 L100 100 Z',
      fixedRatio: false,
      fill: '#fff',
      text: { content: 'hi', defaultColor: '#000', defaultFontName: 'Inter', align: 'middle' },
    };
    const key = await layoutKey(slide, shape, env);
    const measured = await resolveLayout(
      { ...slide, elements: [shape] },
      new Set(['a']),
      signal,
      env,
      async () => new Map([['a', { naturalHeight: 135, top: 15, left: 0, bottom: 20, right: 0 }]]),
    );
    const el = measured!.elements[0] as PPTShapeElement;
    expect(el).toMatchObject({ ...shape, textOverflow: { key, top: 15, bottom: 20 } });
  });
});

it('ignores a forged extent on a move, then drops the stored measurement on a real edit', () => {
  const original = {
    ...text,
    textOverflow: { key: 'v1:' + 'a'.repeat(64), left: 1, right: 2, top: 3, bottom: 4 },
  };
  const move = { ...original, left: 501, textOverflow: { ...original.textOverflow, left: 555 } };
  const before = { ...slide, elements: [original] };
  const moved = prepareLayout(before, { ...slide, elements: [move] }, []);
  expect(moved.targets.size).toBe(0);
  expect(moved.slide.elements[0]).toEqual({ ...original, left: 501 });
  const resize = prepareLayout(before, { ...slide, elements: [{ ...original, width: 100 }] }, []);
  expect(resize.targets.has('a')).toBe(true);
  expect(resize.slide.elements[0]).not.toHaveProperty('textOverflow');
  expect(resize.slide.elements[0]).toHaveProperty('autoHeight', true);
});
