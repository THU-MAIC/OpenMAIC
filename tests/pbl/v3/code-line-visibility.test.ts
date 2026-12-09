// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { observeCodeLine } from '@/components/scene-renderers/pbl/v3/code-line-visibility';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it('yields through the board only when the line is uncovered during its own cue', async () => {
  document.body.innerHTML = `<div data-pbl-focus-owner>
    <main><i></i></main>
    <aside data-companion-area><div class="pbl-explain-board"><b></b></div><section></section></aside>
  </div>`;
  const editor = document.querySelector('main')!;
  const anchor = editor.querySelector('i')!;
  const layers = document.querySelector('aside')!;
  const board = layers.querySelector('.pbl-explain-board')!;
  const boardChild = board.querySelector('b')!;
  const assistant = document.querySelector('section')!;
  board.remove();
  assistant.remove();
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () =>
      [boardChild, assistant, anchor].filter(
        (element) =>
          element.isConnected &&
          !(element === assistant && (assistant.style.left || anchor.style.top === '64px')),
      ),
  });
  let notify!: (ratio: number) => void;
  const observe = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        notify = (ratio) => callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]);
      }
      observe = observe;
      unobserve() {}
      takeRecords() {
        return [];
      }
      disconnect() {}
    },
  );
  vi.useFakeTimers();
  const report = vi.fn();
  const stop = observeCodeLine(anchor, editor, report);
  try {
    notify(1);
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(true);

    layers.append(board);
    report.mockClear();
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(true);

    layers.append(assistant);
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(false);

    // Monaco scrolls its line under a stationary window; the intersection stays 1.
    expect(observe).toHaveBeenCalledTimes(1);
    anchor.style.top = '64px';
    await vi.advanceTimersByTimeAsync(32);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenLastCalledWith(anchor);
    expect(report).toHaveBeenLastCalledWith(false);
    notify(1);
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(true);
    anchor.style.top = '128px';
    await vi.advanceTimersByTimeAsync(0);
    notify(1);
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(false);

    assistant.style.left = '240px';
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(true);
    assistant.style.removeProperty('left');
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(false);
    assistant.remove();
    await vi.advanceTimersByTimeAsync(32);
    expect(report).toHaveBeenLastCalledWith(true);
    notify(0.5);
    expect(report).toHaveBeenLastCalledWith(false);
    report.mockClear();
    notify(0);
    expect(report).toHaveBeenLastCalledWith(false);

    notify(1);
    stop();
    report.mockClear();
    notify(1);
    layers.append(assistant);
    await vi.advanceTimersByTimeAsync(32);
    expect(report).not.toHaveBeenCalled();
  } finally {
    if (hitTest) Object.defineProperty(document, 'elementsFromPoint', hitTest);
    else Reflect.deleteProperty(document, 'elementsFromPoint');
  }
});
