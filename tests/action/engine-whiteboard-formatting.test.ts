// @vitest-environment jsdom
/**
 * Whiteboard text and tables drawn by lecture actions use the same formatting
 * vocabulary as stored slide text, and ordinary content renders unchanged.
 */
import { safeKatexOptions, type PPTElement } from '@openmaic/dsl';
import { SlideElement } from '@openmaic/renderer';
import katex from 'katex';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { ActionEngine } from '@/lib/action/engine';
import type { StageStore } from '@/lib/api/stage-api';
import type { Action } from '@/lib/types/action';

async function draw(action: Record<string, unknown>): Promise<PPTElement> {
  const store = createStore(() => ({
    stage: { id: 'stage-1', name: 'Course', createdAt: 0, updatedAt: 0 },
    scenes: [],
    currentSceneId: null,
    mode: 'playback',
  })) as unknown as StageStore;
  const engine = new ActionEngine(store);
  await engine.execute(
    { id: 'a1', elementId: 'el-1', x: 0, y: 0, width: 400, height: 100, ...action } as Action,
    { silent: true },
  );
  engine.dispose();
  return store.getState().stage!.whiteboard![0].elements[0];
}

const drawText = (content: string) => draw({ type: 'wb_draw_text', content });
const drawTable = (data: unknown[][]) => draw({ type: 'wb_draw_table', data });

/** The DOM the slide renderer produces for an element. */
function rendered(element: PPTElement): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    createElement(SlideElement, { elementInfo: element, elementIndex: 1 }),
  );
  // Style declarations compare by meaning, not by the spacing they were written with.
  for (const node of host.querySelectorAll<HTMLElement>('[style]')) {
    node.setAttribute('style', node.style.cssText);
  }
  return host;
}

describe('ActionEngine whiteboard formatting', () => {
  it.each([
    '<p data-extra="1">Title <b data-extra="1">one</b></p>',
    'Title <b data-extra="1">one</b>',
  ])('keeps formatting and drops unknown attributes in text: %s', async (content) => {
    const host = rendered(await drawText(content));
    expect(host.textContent).toBe('Title one');
    expect(host.querySelector('b')).not.toBeNull();
    expect(host.querySelector('[data-extra]')).toBeNull();
  });

  it('keeps formatting and drops unknown attributes in table cells', async () => {
    const host = rendered(await drawTable([['Total <b data-extra="1">3</b>', 'plain']]));
    expect([...host.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual([
      'Total 3',
      'plain',
    ]);
    expect(host.querySelector('td b')).not.toBeNull();
    expect(host.querySelector('[data-extra]')).toBeNull();
  });

  const ORDINARY = [
    'a < b and c > d',
    'x <= y, R&D, "quoted"',
    'first line\nsecond line',
    'H<sub>2</sub>O',
    '<p style="font-size: 24px; color: #ff0000"><strong>Title</strong></p>',
    '<ul><li>one</li><li>two</li></ul>',
  ];

  it.each(ORDINARY)('renders ordinary text unchanged: %s', async (content) => {
    const element = await drawText(content);
    const authored = content.startsWith('<')
      ? content
      : `<p style="font-size: 18px;">${content}</p>`;
    const expected = rendered({ ...element, content: authored } as PPTElement);
    expect(rendered(element).innerHTML).toBe(expected.innerHTML);
  });

  it('renders ordinary table cells unchanged', async () => {
    const element = await drawTable([ORDINARY]);
    if (element.type !== 'table') throw new Error('expected a table');
    const authored = element.data.map((row) =>
      row.map((cell, index) => ({ ...cell, text: ORDINARY[index] })),
    );
    expect(rendered(element).innerHTML).toBe(rendered({ ...element, data: authored }).innerHTML);
    expect(rendered(element).textContent).toContain('a < b and c > d');
  });

  it('typesets formulas from their unmodified source', async () => {
    const latex = String.raw`\frac{a}{b} < \sqrt{x}`;
    const element = await drawText(`$$${latex}$$`);
    const html = katex.renderToString(
      latex,
      safeKatexOptions({ throwOnError: false, displayMode: true, output: 'html' }),
    );
    expect(element).toMatchObject({ type: 'latex', latex, html });
  });
});
