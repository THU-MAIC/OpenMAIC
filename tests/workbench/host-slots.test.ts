// @vitest-environment jsdom

/** What a host adds on the classroom page and in conversations (`WorkbenchShellExtensions`). */
import { act, createElement, useEffect, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Share2 } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CanvasArea } from '@/components/canvas/canvas-area';
import { CanvasToolbar } from '@/components/canvas/canvas-toolbar';
import { CourseEnd } from '@/components/classroom/course-end/CourseEnd';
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

vi.mock('@/components/stage/scene-renderer', () => ({ SceneRenderer: () => null }));
vi.mock('@/components/whiteboard', () => ({ Whiteboard: () => null }));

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

const toolbar = (mobile = false) =>
  createElement(CanvasToolbar, {
    mobile,
    currentSceneIndex: 0,
    scenesCount: 1,
    engineState: 'idle',
    whiteboardOpen: false,
    onPrevSlide: () => {},
    onNextSlide: () => {},
    onPlayPause: () => {},
    onWhiteboardClose: () => {},
  });

describe('sceneActions', () => {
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
      await render(toolbar(), value);
      expect(texts('b')).toEqual(['c1/p1']);
      await act(async () => useStageStore.setState({ currentSceneId: 'pending' } as never));
      expect(texts('b')).toEqual([]);
    } finally {
      useStageStore.setState(before, true);
    }
  });
});

describe('sceneActions and courseActions on a phone', () => {
  const area = (
    props: { isPendingScene?: boolean; onPlayPause?: () => void; currentScene?: never } = {},
  ) =>
    createElement(CanvasArea, {
      mobile: true,
      hideToolbar: true,
      mode: 'playback',
      currentScene: { id: 'p1', type: 'slide', content: { type: 'slide' } } as never,
      currentSceneIndex: 0,
      scenesCount: 1,
      engineState: 'idle',
      whiteboardOpen: false,
      onPrevSlide: () => {},
      onNextSlide: () => {},
      onPlayPause: () => {},
      onWhiteboardClose: () => {},
      ...props,
    });
  const row = () => document.querySelector('.mobile-canvas-footer')!;
  const chrome = () => document.querySelector<HTMLElement>('.mobile-canvas-chrome')!;
  let before: ReturnType<typeof useStageStore.getState>;
  beforeEach(() => {
    vi.useFakeTimers();
    before = useStageStore.getState();
    useStageStore.setState({
      stage: { id: 'c1', name: 'Course' },
      scenes: [{ id: 'p1' }],
      currentSceneId: 'p1',
    } as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    useStageStore.setState(before, true);
  });

  /** A button's text, or its accessible name when it is an icon. */
  const names = (parent: Element) =>
    [...parent.querySelectorAll('button')].map(
      (button) => button.textContent || button.getAttribute('aria-label'),
    );
  const share = (id: string, name: string, onSelect = () => {}) => ({
    primary: { id: 'share', label: `${id} ${name}`, icon: Share2, onSelect },
  });

  it('are first in the row over the page, and leave playback alone', async () => {
    const pressed = vi.fn();
    const shared = vi.fn();
    const onPlayPause = vi.fn();
    const value: WorkbenchShellExtensions = {
      sceneActions: (courseId, sceneId) =>
        createElement('button', { onClick: pressed }, `${courseId}/${sceneId}`),
      courseActions: ({ id, name }) => share(id, name, shared),
    };
    await render(area({ onPlayPause }), value);
    expect(names(row())).toEqual([
      'c1/p1',
      'c1 Course',
      'mobileClassroom.captions',
      'stage.fullscreen',
    ]);

    await act(async () => row().querySelector('button')!.click());
    await act(async () => vi.advanceTimersByTime(5000));
    expect(pressed).toHaveBeenCalledOnce();
    expect(onPlayPause).not.toHaveBeenCalled();
    expect(chrome().dataset.visible).toBe('true');

    await act(async () => row().querySelectorAll('button')[1].click());
    expect(shared).toHaveBeenCalledOnce();
    expect(onPlayPause).not.toHaveBeenCalled();

    await render(area({ isPendingScene: true }), value);
    expect(row().querySelector('button')!.getAttribute('aria-label')).toBe('c1 Course');
  });

  it('keep the host menu entries behind a button of their own', async () => {
    const value: WorkbenchShellExtensions = {
      courseActions: () => ({ menuItems: [{ id: 'save', label: 'Save', onSelect: () => {} }] }),
    };
    await render(area(), value);
    expect(names(row())).toEqual([
      'stage.moreActions',
      'mobileClassroom.captions',
      'stage.fullscreen',
    ]);
    expect(row().querySelector('[data-testid="mobile-course-host-menu"]')).not.toBeNull();
  });

  it('are in the bar of a quiz, which never shows that row', async () => {
    const pressed = vi.fn();
    const value: WorkbenchShellExtensions = {
      sceneActions: (courseId, sceneId) =>
        createElement('button', { onClick: pressed }, `${courseId}/${sceneId}`),
      courseActions: ({ id, name }) => share(id, name),
    };
    const quiz = { id: 'q1', type: 'quiz', content: { type: 'quiz', questions: [] } } as never;
    const bar = () => document.querySelector('[data-testid="mobile-quiz-navigation"]')!;
    const labels = (parent: Element) =>
      [...parent.querySelectorAll('button')].map(
        (button) => button.textContent || button.getAttribute('aria-label'),
      );
    await render(area({ currentScene: quiz }), value);
    expect(chrome().dataset.visible).toBe('false');
    expect(labels(bar())).toEqual(['common.back', 'c1/q1', 'c1 Course']);
    expect(labels(row())).toEqual(['mobileClassroom.captions', 'stage.fullscreen']);
    await act(async () => bar().querySelectorAll('button')[1].click());
    expect(pressed).toHaveBeenCalledOnce();

    await render(area({ currentScene: quiz }));
    expect(labels(bar())).toEqual(['common.back']);
  });

  it('are not in the playback toolbar as well', async () => {
    const value: WorkbenchShellExtensions = { sceneActions: () => createElement('b', null, 'x') };
    await render(toolbar(true), value);
    expect(texts('b')).toEqual([]);
    await render(toolbar(false), value);
    expect(texts('b')).toEqual(['x']);
  });

  it('leave the row as it is without a host', async () => {
    await render(area());
    expect([...row().children].map((child) => child.tagName)).toEqual(['BUTTON', 'BUTTON']);
  });
});

describe('courseEndSection', () => {
  it('is in the card at the end of a course', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const card = (section?: ReactElement) =>
      createElement(CourseEnd, {
        summary: { unattemptedQuizIds: [], quiz: null } as never,
        courseName: 'Course',
        pageCount: 1,
        blurBehind: false,
        section,
        onAction: () => {},
        onDismiss: () => {},
      });
    await render(card());
    expect(document.querySelector('[data-testid="course-end-host-section"]')).toBeNull();
    await render(card(createElement('b', null, 'Rate this course')));
    expect(texts('[data-testid="course-end-host-section"]')).toEqual(['Rate this course']);
  });
});
