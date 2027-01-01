// After building the renderer, run from this package with Chromium installed:
// node --test test/measureText.browser.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

test('classroom measurements match playback and always release the temporary canvas', async (t) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import { createElement as h } from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { SlideCanvas, SlideRendererProvider, measureClassroomText, measureClassroomTextMetrics } from '../dist/index.js';
        import 'katex/dist/katex.min.css';
        const root = createRoot(document.getElementById('play'));
        window.play = slide => flushSync(() => root.render(h(SlideRendererProvider,
          { slide, classroomSizing: true }, h(SlideCanvas, { slide, scale: 1 }))));
        window.measure = measureClassroomText;
        window.metrics = measureClassroomTextMetrics;
      `,
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    bundle: true,
    minify: true,
    write: false,
    outfile: 'browser.js',
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent('<!doctype html><div id="play"></div>');
  await page.addStyleTag({ content: outputFiles.find((f) => f.path.endsWith('.css')).text });
  await page.addScriptTag({ content: outputFiles.find((f) => f.path.endsWith('.js')).text });

  const label = {
    defaultFontName: 'sans-serif',
    defaultColor: '#000',
    lineHeight: 1.5,
    content: '<p style="font-size:20px">课堂文字 sample text<br>second line<br>third line</p>',
  };
  const text = {
    ...label,
    id: 'text',
    type: 'text',
    left: 40,
    top: 50,
    rotate: 0,
    width: 180,
    height: 40,
  };
  const slide = {
    id: 's',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    elements: [
      text,
      { ...text, id: 'formula', content: '<p>Math <span data-inline-math="x^2">x^2</span></p>' },
      ...['top', 'middle', 'bottom'].map((align) => ({
        id: align,
        type: 'shape',
        left: 50,
        top: 30,
        width: 180,
        height: 40,
        rotate: 0,
        flipV: align === 'top',
        flipH: true,
        viewBox: [180, 40],
        path: 'M0 0 H180 V40 H0 Z',
        fill: '#fff',
        text: { ...label, align },
      })),
      { ...text, id: 'vertical', vertical: true },
      { ...text, id: 'ignored' },
    ],
  };
  const result = await page.evaluate(async (slide) => {
    const before = JSON.stringify(slide);
    const ids = new Set(slide.elements.map((e) => e.id));
    ids.delete('ignored');
    const measured = await window.measure(slide, ids);
    window.play(slide);
    await document.fonts.ready;
    const playback = {};
    for (const { id, type } of slide.elements) {
      const frame = document.querySelector('#slide-element-' + id + ' .base-element-' + type);
      const body = frame
        .querySelector(type === 'text' ? '.element-content' : '.shape-text > div')
        .getBoundingClientRect();
      const box = frame.getBoundingClientRect();
      playback[id] = [
        Math.ceil(body.height),
        Math.max(0, box.top - body.top),
        Math.max(0, body.bottom - box.bottom),
      ];
    }
    return {
      measured: Object.fromEntries(measured),
      playback,
      unchanged: before === JSON.stringify(slide),
      math: !!document.querySelector('#play .katex'),
    };
  }, slide);
  assert.ok(result.unchanged && result.math);
  assert.deepEqual(Object.keys(result.measured), ['text', 'formula', 'top', 'middle', 'bottom']);
  for (const [id, m] of Object.entries(result.measured)) {
    assert.deepEqual([m.naturalHeight, m.top, m.bottom], result.playback[id], id);
    assert.equal(m.left + m.right, 0);
  }
  assert.ok(
    result.measured.text.bottom > 0 &&
      result.measured.top.top === 0 &&
      result.measured.bottom.bottom === 0,
  );

  // Use the installed font to find a one-pixel wrap boundary instead of
  // assuming identical font metrics across browser hosts.
  const wrap = await page.evaluate(async (slide) => {
    const text = {
      ...slide.elements[0],
      width: 800,
      content: '<p><span style="font-size:20px">课堂 sample</span></p>',
    };
    window.play({ ...slide, elements: [text] });
    await document.fonts.ready;
    const span = document.querySelector('#play .ProseMirror-static span');
    const fit = Math.ceil(span.getBoundingClientRect().width) + 20;
    const elements = [fit - 1, fit].map((width, i) => ({ ...text, width, id: 'wrap' + i }));
    const sample = { ...slide, elements };
    const layouts = await window.measure(sample, new Set(elements.map((e) => e.id)));
    window.play(sample);
    return elements.map(({ id }) => [
      layouts.get(id).naturalHeight,
      Math.ceil(
        document.querySelector('#slide-element-' + id + ' .element-content').getBoundingClientRect()
          .height,
      ),
    ]);
  }, slide);
  assert.ok(wrap[0][0] > wrap[1][0]);
  for (const [measured, played] of wrap) assert.equal(measured, played);

  // Horizontal overflow remains local even for an externally rotated frame.
  const sides = await page.evaluate(async (slide) => {
    const element = {
      ...slide.elements[0],
      rotate: 90,
      content: '<p style="margin-left:-25px;margin-right:-30px">offset</p>',
    };
    return (await window.measure({ ...slide, elements: [element] }, new Set([element.id]))).get(
      element.id,
    );
  }, slide);
  assert.deepEqual([sides.left, sides.right], [15, 20]);

  for (const mode of ['reject', 'timeout', 'abort']) {
    const size = await page.evaluate(
      async ({ slide, mode }) => {
        const control = new AbortController();
        document.fonts.load = () =>
          mode === 'reject' ? Promise.reject(new Error('font failed')) : new Promise(() => {});
        try {
          const pending = window.measure(slide, new Set(['text']), control.signal);
          if (mode === 'abort') {
            control.abort();
            // Cancellation must clean up before the ordinary timeout.
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (document.querySelector('body > div:not(#play)'))
              throw new Error('probe still mounted');
          }
          return (await pending).size;
        } finally {
          delete document.fonts.load;
        }
      },
      { slide, mode },
    );
    assert.equal(size, 0, mode);
    assert.equal(await page.locator('body > div:not(#play)').count(), 0, mode);
  }
  await t.test('nested layout boxes and outside list markers', async () => {
    const result = await page.evaluate(async (slide) => {
      const elements = [
        [
          'rule',
          '<p style="font-size:28px"><span data-inline-math="\\rule{6em}{0.08em}">rule</span></p>',
        ],
        [
          'block',
          '<p><span style="display:inline-block;width:200px;height:8px;background:black"></span></p>',
        ],
        ['list', '<ol style="font-size:40px"><li>First</li><li>Second</li></ol>'],
        ['inside', '<ol><li style="list-style-position:inside">First</li></ol>'],
        ['plain', '<ol style="list-style-type:none"><li>First</li></ol>'],
        ['root', '<p><span data-inline-math="\\sqrt{2}">root</span></p>'],
      ].map(([id, content]) => ({ ...slide.elements[0], id, content, width: 75, height: 160 }));
      const sample = { ...slide, elements };
      const layouts = await window.measure(sample, new Set(elements.map((e) => e.id)));
      const metrics = await window.metrics(sample, new Set(['plain', 'inside']));
      window.play(sample);
      await document.fonts.ready;
      const frame = document.querySelector('#slide-element-rule .base-element-text');
      const ruleRight =
        frame.querySelector('.katex').getBoundingClientRect().right -
        frame.getBoundingClientRect().right;
      return {
        layouts: Object.fromEntries(layouts),
        metrics: Object.fromEntries(metrics),
        ruleRight,
      };
    }, slide);
    const { layouts, ruleRight } = result;
    assert.ok(ruleRight > 100);
    assert.equal(layouts.rule.right, ruleRight);
    assert.equal(layouts.block.right, 135);
    assert.equal(layouts.list, undefined);
    assert.ok(layouts.plain);
    assert.ok(layouts.inside);
    assert.deepEqual(result.metrics, { plain: layouts.plain, inside: layouts.inside });
    // The wide, clipped SVG inside the radical must not count as overflow.
    assert.equal(layouts.root.right, 0);
  });

  await t.test(
    'outside markers allow a stable text height but no overflow assertions',
    async () => {
      const rows = await page.evaluate(async (slide) => {
        const [text, , shape] = slide.elements;
        const rows = [];
        for (const count of [1, 5, 1]) {
          const items = '<li><p>Water and ice</p></li>'.repeat(count);
          const ul = '<ul>' + items + '</ul>';
          const ol = '<ol>' + items + '</ol>';
          const elements = [
            text,
            { ...text, id: 'bullets', content: ul },
            { ...text, id: 'numbers', content: ol },
            { ...text, id: 'mixed', content: '<p>Title</p>' + ul + ol },
            { ...shape, text: { ...shape.text, content: ol } },
            { ...text, id: 'vertical', content: ul, vertical: true },
          ];
          const sample = { ...slide, elements };
          const before = JSON.stringify(sample);
          const ids = new Set(elements.map((el) => el.id));
          const complete = await window.measure(sample, ids);
          const metrics = await window.metrics(sample, ids);
          window.play(sample);
          await document.fonts.ready;
          const expected = Object.fromEntries(complete);
          for (const id of ['bullets', 'numbers', 'mixed']) {
            const box = document.querySelector('#slide-element-' + id + ' .element-content');
            expected[id] = { naturalHeight: Math.ceil(box.getBoundingClientRect().height) };
          }
          rows.push({
            complete: [...complete.keys()],
            actual: Object.fromEntries(metrics),
            expected,
            unchanged: JSON.stringify(sample) === before,
          });
        }
        return rows;
      }, slide);
      for (const row of rows) {
        assert.deepEqual(row.complete, ['text']);
        assert.deepEqual(row.actual, row.expected);
        assert.ok(row.unchanged);
      }
      for (const id of ['bullets', 'numbers', 'mixed']) {
        assert.ok(rows[1].actual[id].naturalHeight > rows[0].actual[id].naturalHeight);
        assert.deepEqual(rows[2].actual[id], rows[0].actual[id]);
      }
      assert.equal(await page.locator('body > div:not(#play)').count(), 0);
    },
  );

  await t.test(
    'a list changing height between frames leaves stable siblings measurable',
    async () => {
      const ids = await page.evaluate(async (slide) => {
        const list = { ...slide.elements[0], content: '<ul><li>First</li></ul>' };
        const elements = ['stable', 'changing'].map((id) => ({ ...list, id }));
        let frame;
        let tall = false;
        const resize = () => {
          const box = document.querySelector('#layout-probe-changing .element-content');
          tall = !tall;
          if (box) box.style.paddingBottom = tall ? '40px' : '10px';
          frame = requestAnimationFrame(resize);
        };
        resize();
        try {
          const metrics = await window.metrics(
            { ...slide, elements },
            new Set(['stable', 'changing']),
          );
          return [...metrics.keys()];
        } finally {
          cancelAnimationFrame(frame);
        }
      }, slide);
      assert.deepEqual(ids, ['stable']);
    },
  );

  await t.test('missing browser APIs leave no mounted probe or page errors', async () => {
    for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver']) {
      const size = await page.evaluate(
        async ({ slide, key }) => {
          const original = window[key];
          try {
            window[key] = undefined;
            return (await window.measure(slide, new Set(['text']))).size;
          } finally {
            window[key] = original;
          }
        },
        { slide, key },
      );
      assert.equal(size, 0, key);
      assert.equal(await page.locator('body > div:not(#play)').count(), 0, key);
    }
  });
  await t.test('measuring many formulas leaves the same frame available for playback', async () => {
    const result = await page.evaluate(async (slide) => {
      const formula = (source) => `<span data-inline-math="${source}">${source}</span>`;
      const sample = (content) => ({ ...slide, elements: [{ ...slide.elements[0], content }] });
      // Exceed the synchronous formula budget with distinct, uncached expressions.
      const heavy = sample(Array.from({ length: 110 }, (_, i) => formula(`a_{${i}}`)).join(' '));
      await new Promise(requestAnimationFrame);
      const pending = window.measure(heavy, new Set(['text']));
      window.play(sample(formula('q^2')));
      const visible = () => {
        const math = document.querySelector('#play .katex[data-inline-math="q^2"]');
        return !!math && getComputedStyle(math).visibility === 'visible';
      };
      const immediate = visible();
      await new Promise(requestAnimationFrame);
      const nextFrame = visible();
      return { immediate, nextFrame, measured: (await pending).has('text') };
    }, slide);
    assert.deepEqual(result, { immediate: true, nextFrame: true, measured: true });
  });

  assert.deepEqual(errors, []);
});
