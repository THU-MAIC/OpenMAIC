// @vitest-environment jsdom

/** What a host adds on the classroom page and in conversations (`WorkbenchShellExtensions`). */
import { act, createElement, useEffect, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CanvasToolbar } from '@/components/canvas/canvas-toolbar';
import { useErrorToast } from '@/components/error-action';
import { TechnicalDetails } from '@/components/technical-details';
import { ChatTimeline } from '@/components/workbench/chat/chat-timeline';
import { useStageStore } from '@/lib/store';
import type { ChatNode } from '@/lib/workbench/session-store';
import {
  WorkbenchShellExtensionsProvider,
  type WorkbenchShellExtensions,
} from '@/lib/workbench/shell-extensions';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  toastError.mockReset();
  vi.unstubAllGlobals();
});

const render = (element: ReactElement, value: WorkbenchShellExtensions = {}) =>
  act(async () => root.render(createElement(WorkbenchShellExtensionsProvider, { value }, element)));
const texts = (selector: string) =>
  [...document.querySelectorAll(selector)].map((node) => node.textContent);

describe('messageActions', () => {
  const reply = (id: string): ChatNode => ({
    key: id,
    messageId: id,
    kind: 'assistant',
    text: `text ${id}`,
  });
  const chat: ChatNode[] = [
    { key: 'u1', kind: 'user', text: 'first' },
    reply('a1'),
    reply('a2'),
    { key: 'u2', kind: 'user', text: 'second' },
    reply('b1'),
  ];
  const timeline = (turnActive: boolean) =>
    createElement(ChatTimeline, { sessionId: 's1', chat, plan: [], turnActive });
  const value: WorkbenchShellExtensions = {
    messageActions: (sessionId, { id, text }) =>
      createElement('b', null, `${sessionId}/${id}/${text}`),
  };

  it('are under the last text of each reply, once it is finished', async () => {
    await render(timeline(true), value);
    expect(texts('b')).toEqual(['s1/a2/text a2']);
    await render(timeline(false), value);
    expect(texts('b')).toEqual(['s1/a2/text a2', 's1/b1/text b1']);
  });
});

describe('errorAction', () => {
  const value: WorkbenchShellExtensions = {
    errorAction: (code) => (code === 'NO_CREDITS' ? createElement('b', null, 'Top up') : null),
  };

  it('is beside a failure of its code, on a page and in a conversation', async () => {
    await render(createElement(TechnicalDetails, { code: 'NO_CREDITS' }), value);
    expect(texts('b')).toEqual(['Top up']);
    await render(createElement(TechnicalDetails, { code: 'OTHER' }), value);
    expect(texts('b')).toEqual([]);
    const failed = { key: 'e1', kind: 'system', tone: 'error', text: '', errorCode: 'NO_CREDITS' };
    await render(createElement(ChatTimeline, { chat: [failed as ChatNode], plan: [] }), value);
    expect(texts('b')).toEqual(['Top up']);
  });

  it('can do again what the page can', async () => {
    const retry = vi.fn();
    const errorAction = vi.fn(() => null);
    await render(createElement(TechnicalDetails, { code: 'NO_CREDITS', onRetry: retry }), {
      errorAction,
    });
    expect(errorAction).toHaveBeenLastCalledWith('NO_CREDITS', retry);
  });

  it('is in the toast of a refused message, which is as before without one', async () => {
    function Probe() {
      const say = useErrorToast();
      useEffect(() => {
        for (const code of ['NO_CREDITS', 'OTHER', undefined]) say('Not sent', code);
      }, [say]);
      return null;
    }
    await render(createElement(Probe), value);
    expect(toastError.mock.calls).toEqual([
      ['Not sent', { action: expect.anything() }],
      ['Not sent'],
      ['Not sent'],
    ]);
  });
});

describe('sceneActions', () => {
  const toolbar = createElement(CanvasToolbar, {
    currentSceneIndex: 0,
    scenesCount: 1,
    engineState: 'idle',
    whiteboardOpen: false,
    onPrevSlide: () => {},
    onNextSlide: () => {},
    onPlayPause: () => {},
    onWhiteboardClose: () => {},
  });
  const value: WorkbenchShellExtensions = {
    sceneActions: (courseId, sceneId) => createElement('b', null, `${courseId}/${sceneId}`),
  };

  it('are for the page on screen, and not for one still to be generated', async () => {
    const before = useStageStore.getState();
    try {
      useStageStore.setState({
        stage: { id: 'c1', name: 'Course' },
        scenes: [{ id: 'p1' }],
        currentSceneId: 'p1',
      } as never);
      await render(toolbar, value);
      expect(texts('b')).toEqual(['c1/p1']);
      await act(async () => useStageStore.setState({ currentSceneId: 'pending' } as never));
      expect(texts('b')).toEqual([]);
    } finally {
      useStageStore.setState(before, true);
    }
  });
});
