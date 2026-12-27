// @vitest-environment jsdom

import { act, createElement, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TextBlock } from '@/components/workbench/chat/text-block';

const roots: Root[] = [];
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

function mountText(text: string, streaming: boolean) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(createElement(TextBlock, { text, streaming })));
  return { host, root };
}

describe('Workbench assistant Markdown lifecycle', () => {
  it.each([false, true])('keeps every paragraph after a comparison (paced: %s)', (paced) => {
    const { host, root } = mountText('', false);
    const props = paced ? ({ variant: 'lesson', paced } as const) : {};
    const answer = 'f<u<2f\n\nFirst.\n\nSecond.\n\nThird.';
    function check(text: string, streaming: boolean) {
      act(() => root.render(createElement(TextBlock, { ...props, text, streaming })));
      const paragraphs = Array.from(host.querySelectorAll('p'), (p) => p.textContent);
      expect(paragraphs).toEqual(text.trimEnd().split('\n\n'));
    }
    for (let end = 1; end <= answer.length; end++) check(answer.slice(0, end), true);
    check(answer, false);
  });

  it.each([
    ['$f<u<2f$', 'annotation', 'f<u<2f'],
    ['<u>focus</u>', 'u', 'focus'],
    ['```\nf<u<2f\n```', 'code', 'f<u<2f'],
  ])('preserves %s during and after streaming', (text, selector, expected) => {
    const { host, root } = mountText('', false);
    for (const streaming of [true, false]) {
      act(() => root.render(createElement(TextBlock, { text, streaming, variant: 'lesson' })));
      expect(host.querySelector(selector)?.textContent).toBe(expected);
    }
  });

  it('commits paced lesson Markdown at the playhead, including incomplete emphasis', () => {
    const { host, root } = mountText('', false);
    const commits: string[] = [];
    function Lesson({ text }: { text: string }) {
      useLayoutEffect(() => {
        commits.push(host.querySelector('[data-streamdown="strong"]')?.textContent ?? '');
      }, [text]);
      return createElement(TextBlock, { text, variant: 'lesson', streaming: true, paced: true });
    }
    act(() => root.render(createElement(Lesson, { text: 'Read **one' })));
    act(() => root.render(createElement(Lesson, { text: 'Read **one more' })));
    expect(commits).toEqual(['one', 'one more']);
  });

  it('renders a display formula as its standard flow fence streams in', () => {
    const live = mountText('$$\n', true);

    act(() => live.root.render(createElement(TextBlock, { text: '$$\nx', streaming: true })));
    expect(live.host.querySelector('.katex-display')).not.toBeNull();
    expect(live.host.querySelector('annotation')?.textContent).toBe('x');

    const complete = '$$\nx + y\n$$';
    act(() => live.root.render(createElement(TextBlock, { text: complete, streaming: true })));
    expect(live.host.querySelector('annotation')?.textContent).toBe('x + y');

    act(() => live.root.render(createElement(TextBlock, { text: complete, streaming: false })));
    const replay = mountText(complete, false);
    expect(live.host.innerHTML).toBe(replay.host.innerHTML);
  });

  it.each([
    ['complete', '$$\nx\n$$'],
    ['unfinished', '$$\nx'],
  ])('settles a %s display formula without changing its rendered result', (_case, text) => {
    const live = mountText(text, true);

    act(() => live.root.render(createElement(TextBlock, { text, streaming: false })));
    const replay = mountText(text, false);

    expect(live.host.querySelectorAll('.katex-display')).toHaveLength(1);
    expect(live.host.innerHTML).toBe(replay.host.innerHTML);
  });
});
