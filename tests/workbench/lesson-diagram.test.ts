// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextBlock } from '@/components/workbench/chat/text-block';
import { renderLessonDiagram } from '@/components/workbench/chat/render-lesson-diagram';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/workbench/chat/render-lesson-diagram', () => ({
  renderLessonDiagram: vi.fn(async () => 'data:image/svg+xml,test'),
}));

const code = ['flowchart TD', 'accDescr: A draft becomes a saved task.', 'A[Draft] --> B[Saved]'];
const fence = '```';
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render(text: string, streaming = false, paced = false) {
  await act(async () =>
    root.render(createElement(TextBlock, { text, streaming, paced, variant: 'lesson' })),
  );
}
const markdown = (lines: string[], closed = true) =>
  [fence + 'mermaid', ...lines, ...(closed ? [fence] : [])].join('\n');

describe('lesson diagrams in tutor replies', () => {
  it.each([false, true])(
    'waits for a closed fence and renders only once as the next words arrive (paced=%s)',
    async (paced) => {
      await render(markdown(code.slice(0, 2), false), true, paced);
      await render(markdown(code, false), true, paced);
      expect(renderLessonDiagram).not.toHaveBeenCalled();
      expect(host.querySelector('figure')?.getAttribute('aria-busy')).toBe('true');
      expect(host.textContent).not.toContain('flowchart TD');
      await render(markdown(code), true, paced);
      expect(host.querySelector('img')?.alt).toBe('A draft becomes a saved task.');
      await render(markdown(code) + '\n\nNext', true, paced);
      await render(markdown(code) + '\n\nNext step.', false, paced);
      expect(renderLessonDiagram).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('Next step.');
    },
  );

  it('keeps the takeaway visible when the diagram cannot be drawn or the input requests an interactive link', async () => {
    vi.mocked(renderLessonDiagram).mockRejectedValueOnce(new Error('invalid graph'));
    await render(markdown(code));
    expect(host.querySelector('figcaption')?.textContent).toBe('A draft becomes a saved task.');
    expect(host.querySelector('img')).toBeNull();
    await render(markdown([...code, 'click A "javascript:alert(1)"']));
    expect(renderLessonDiagram).toHaveBeenCalledTimes(1);
    expect(host.querySelector('a, pre, iframe, svg, img')).toBeNull();
    expect(host.textContent).not.toContain('javascript:');
  });

  it('leaves real examples as code and an acknowledgement as a normal paragraph', async () => {
    await render([fence + 'python', 'tasks.append(task)', fence].join('\n'));
    expect(host.querySelector('[data-language="python"] code')?.textContent).toContain(
      'tasks.append',
    );
    await render('We can start now.');
    expect(host.querySelector('p')?.textContent).toBe('We can start now.');
    expect(host.querySelector('pre, figure, h2')).toBeNull();
    expect(renderLessonDiagram).not.toHaveBeenCalled();
  });
});
