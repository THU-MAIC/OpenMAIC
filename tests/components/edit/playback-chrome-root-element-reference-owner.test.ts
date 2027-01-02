// @vitest-environment jsdom

import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  sendMessage: vi.fn(),
  whiteboardOpen: false,
  runtimeProjection: null as {
    stageId: string;
    lastSeq: number | null;
    whiteboard: import('@/lib/types/stage').Whiteboard | null;
  } | null,
  roundtableProps: undefined as Record<string, unknown> | undefined,
  canvasProps: undefined as Record<string, unknown> | undefined,
  coursewareReferenceEnabled: true,
  topicActive: false,
  engineMode: 'idle' as 'idle' | 'playing' | 'paused',
  engineOptions: undefined as
    | {
        beforeSpeech?: () => void;
        onModeChange?: (mode: 'idle' | 'playing' | 'paused') => void;
        onProgress?: (snapshot: { actionIndex: number; sceneId: string }) => void;
        onUserInterrupt?: (text: string) => void;
        onComplete?: () => void;
      }
    | undefined,
  startLecture: vi.fn(),
  endSession: vi.fn(),
  engineStop: vi.fn(),
  enginePause: vi.fn(),
  sendFrameMessage: vi.fn(),
  hiddenFrameMessage: vi.fn(),
  engineStart: vi.fn(),
  engineContinuePlayback: vi.fn(),
  handleUserInterrupt: vi.fn(),
  ttsCleanup: vi.fn(),
  prime: vi.fn(),
  endActiveSession: vi.fn(),
  chatAreaProps: undefined as Record<string, unknown> | undefined,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));

const textElement = {
  id: 'text-1',
  type: 'text',
  content: '<p>First grounded fact</p>',
  defaultFontName: 'Arial',
  defaultColor: '#000',
  left: 0,
  top: 0,
  width: 100,
  height: 40,
  rotate: 0,
};
const shapeElement = {
  id: 'shape-1',
  type: 'shape',
  viewBox: [100, 100],
  path: 'M0 0',
  fixedRatio: false,
  fill: '#fff',
  left: 0,
  top: 0,
  width: 100,
  height: 40,
  rotate: 0,
};
const scene = {
  id: 'scene-1',
  stageId: 'stage-1',
  title: 'Slide',
  order: 0,
  type: 'slide',
  actions: [],
  content: {
    type: 'slide',
    canvas: { elements: [textElement, shapeElement] },
  },
};
const secondScene = {
  ...scene,
  id: 'scene-2',
  title: 'Second slide',
  order: 1,
};
const interactiveScene = {
  id: 'scene-interactive',
  stageId: 'stage-1',
  title: 'Projectile simulation',
  order: 0,
  type: 'interactive',
  actions: [],
  content: {
    type: 'interactive',
    widgetType: 'simulation',
    html: '<label for="angle-slider">Angle</label><input id="angle-slider" type="range" min="0" max="90" value="45">',
  },
};
const quizScene = {
  ...scene,
  id: 'scene-quiz',
  type: 'quiz',
  content: { type: 'quiz', questions: [] },
};

const stageState = {
  mode: 'playback',
  stage: { id: 'stage-1', whiteboard: [] as import('@/lib/types/stage').Whiteboard[] },
  getCurrentScene: () =>
    stageState.scenes.find((candidate) => candidate.id === stageState.currentSceneId),
  scenes: [scene, secondScene] as Array<typeof scene | typeof interactiveScene | typeof quizScene>,
  currentSceneId: scene.id,
  setCurrentSceneId: vi.fn((sceneId: string) => {
    stageState.currentSceneId = sceneId;
  }),
  generatingOutlines: [],
  outlines: [],
};

vi.mock('@/lib/store', () => {
  const useStageStore = Object.assign(() => stageState, {
    use: {
      failedOutlines: () => [],
      generationComplete: () => true,
      generationInterrupted: () => false,
    },
    getState: () => stageState,
  });
  return { useStageStore };
});

vi.mock('@/lib/store/canvas', () => ({
  useCanvasStore: {
    use: {
      whiteboardOpen: () => mocks.whiteboardOpen,
      runtimeWhiteboardProjection: () => mocks.runtimeProjection,
      whiteboardClearing: () => false,
      setWhiteboardOpenManually: () => (open: boolean) => {
        mocks.whiteboardOpen = open;
      },
    },
    getState: () => ({
      whiteboardOpen: mocks.whiteboardOpen,
      runtimeWhiteboardProjection: mocks.runtimeProjection,
      whiteboardClearing: false,
    }),
  },
}));

const settingsState = {
  sidebarCollapsed: false,
  setSidebarCollapsed: vi.fn(),
  chatAreaWidth: 320,
  setChatAreaWidth: vi.fn(),
  chatAreaCollapsed: false,
  setChatAreaCollapsed: vi.fn(),
  setTTSMuted: vi.fn(),
  setTTSVolume: vi.fn(),
  selectedAgentIds: [],
  ttsMuted: false,
  ttsEnabled: false,
  ttsVolume: 1,
  playbackSpeed: 1,
  autoPlayLecture: false,
};
vi.mock('@/lib/store/settings', () => ({
  useSettingsStore: Object.assign(
    (selector: (state: typeof settingsState) => unknown) => selector(settingsState),
    { getState: () => settingsState },
  ),
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'chat.lectureNotes.pageLabel') return `Page ${options?.n}`;
      const summaries: Record<string, string> = {
        'chat.elementReference.summary.noText': 'No text',
        'chat.elementReference.summary.emptyContent': 'No content',
        'chat.elementReference.summary.code': 'Code',
        'chat.elementReference.summary.line': 'Line',
        'chat.elementReference.summary.imageMetadata': 'Image (metadata only)',
        'chat.elementReference.summary.videoMetadata': 'Video (metadata only)',
        'chat.elementReference.summary.audioMetadata': 'Audio (metadata only)',
        'edit.element.text': 'Text',
        'edit.element.image': 'Image',
        'edit.element.shape': 'Shape',
        'edit.element.line': 'Line',
        'edit.element.chart': 'Chart',
        'edit.element.table': 'Table',
        'edit.element.latex': 'Formula',
        'edit.element.video': 'Video',
        'edit.element.audio': 'Audio',
        'edit.element.code': 'Code',
        'edit.sceneType.interactive': 'Interactive',
      };
      return summaries[key] ?? key;
    },
  }),
}));

vi.mock('@/components/stage/scene-sidebar', () => ({ SceneSidebar: () => null }));
vi.mock('@/components/header', () => ({ Header: () => null }));
vi.mock('@/components/canvas/canvas-area', async () => {
  const React = await import('react');
  return {
    CanvasArea: (props: Record<string, unknown>) => {
      mocks.canvasProps = props;
      return React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'pick-text',
          onClick: () =>
            (props.onPickElement as ((element: unknown) => void) | undefined)?.(textElement),
        },
        'pick text',
      );
    },
  };
});
vi.mock('@/components/roundtable', async () => {
  const React = await import('react');
  return {
    Roundtable: (props: Record<string, unknown>) => {
      mocks.roundtableProps = props;
      const pill = props.elementReferencePill as
        | { sceneLabel: string; displaySummary: string; elementType: string }
        | undefined;
      return React.createElement(
        'div',
        null,
        props.showElementReference
          ? React.createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'toggle-pick',
                onClick: () => (props.onToggleElementPick as (() => void) | undefined)?.(),
              },
              'toggle pick',
            )
          : null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'send',
            onClick: () =>
              (props.onMessageSend as ((message: string) => void) | undefined)?.('Explain this'),
          },
          'send',
        ),
        pill
          ? React.createElement(
              'div',
              { 'data-testid': 'owner-pill' },
              `${pill.sceneLabel} · ${pill.elementType} · ${pill.displaySummary}`,
            )
          : null,
      );
    },
  };
});
vi.mock('@/components/chat/chat-area', async () => {
  const React = await import('react');
  return {
    ChatArea: React.forwardRef(function MockChatArea(props: Record<string, unknown>, ref) {
      React.useEffect(() => {
        mocks.chatAreaProps = props;
      });
      React.useImperativeHandle(ref, () => ({
        sendMessage: mocks.sendMessage,
        endActiveSession: mocks.endActiveSession,
        endSession: mocks.endSession,
        startLecture: mocks.startLecture,
        addLectureMessage: vi.fn(),
        getLectureMessageId: vi.fn(),
        startDiscussion: vi.fn(),
        switchToTab: vi.fn(),
        resumeActiveLiveBuffer: vi.fn(),
        pauseActiveLiveBuffer: vi.fn(),
        stopActiveSession: vi.fn(),
        continueActiveSoftClosingSession: vi.fn(),
        getActiveSessionType: vi.fn(),
        pauseBuffer: vi.fn(),
        resumeBuffer: vi.fn(),
        resumeActiveSession: vi.fn(),
      }));
      return null;
    }),
  };
});

vi.mock('@/lib/playback', () => ({
  PlaybackEngine: class {
    constructor(
      _scenes: unknown,
      _actionEngine: unknown,
      _audioPlayer: unknown,
      options: {
        beforeSpeech?: () => void;
        onModeChange?: (mode: 'idle' | 'playing' | 'paused') => void;
        onUserInterrupt?: (text: string) => void;
        onComplete?: () => void;
      },
    ) {
      mocks.engineOptions = options;
      options.onModeChange?.(mocks.engineMode);
    }
    stop() {
      mocks.engineStop();
    }
    handleDiscussionError() {}
    getMode() {
      return mocks.engineMode;
    }
    isExhausted() {
      return false;
    }
    canJumpToAction() {
      return false;
    }
    jumpToAction() {
      return Promise.resolve(false);
    }
    handleUserInterrupt(text: string) {
      mocks.handleUserInterrupt(text);
      mocks.engineOptions?.onUserInterrupt?.(text);
    }
    start() {
      mocks.engineStart();
    }
    continuePlayback() {
      mocks.engineContinuePlayback();
    }
    pause() {
      mocks.enginePause();
    }
    confirmDiscussion() {}
    skipDiscussion() {}
  },
  computePlaybackView: () => ({ kind: 'idle', isTopicActive: mocks.topicActive }),
  shouldAutoResumeLecture: () => false,
}));
vi.mock('@/lib/playback/action-navigation', () => ({
  canJumpWithinReconstructablePrefix: () => false,
  isUnsafePlaybackNavigationAction: () => false,
}));
vi.mock('@/lib/playback/action-resume', () => ({
  getActionResumeRestoreCursor: () => ({ actionIndex: 0, position: null }),
  clearActionResumePosition: vi.fn(),
  createActionResumePosition: vi.fn(),
  getActionResumeStorageKey: () => 'resume-key',
  readActionResumeState: () => null,
  saveActionResumePosition: vi.fn(),
}));
vi.mock('@/lib/playback/position', () => ({
  currentPosition: () => null,
  flushPositions: vi.fn(),
  loadPosition: vi.fn().mockResolvedValue(null),
  moveToStep: vi.fn(),
}));
vi.mock('@/lib/action/engine', () => ({ ActionEngine: class {} }));
vi.mock('@/lib/utils/audio-player', () => ({
  createAudioPlayer: () => ({
    destroy: vi.fn(),
    setMuted: vi.fn(),
    setVolume: vi.fn(),
    setPlaybackRate: vi.fn(),
  }),
}));
vi.mock('@/lib/hooks/use-discussion-tts', () => ({
  useDiscussionTTS: () => ({
    cleanup: mocks.ttsCleanup,
    prime: mocks.prime,
    pause: vi.fn(),
    resume: vi.fn(),
    handleSegmentSealed: vi.fn(),
    shouldHold: vi.fn(() => false),
  }),
}));
vi.mock('@/lib/store/widget-iframe', () => ({
  useWidgetIframeStore: {
    getState: () => ({
      getSendMessage: () => undefined,
      sendMessageByScene: {
        'scene-1': mocks.sendFrameMessage,
        'scene-2': mocks.hiddenFrameMessage,
      },
    }),
  },
}));
vi.mock('@/lib/orchestration/registry/store', () => ({
  agentsToParticipants: () => [],
  useAgentRegistry: Object.assign(
    (selector: (state: { agents: Record<string, unknown> }) => unknown) => selector({ agents: {} }),
    { getState: () => ({ getAgent: () => undefined }) },
  ),
}));
vi.mock('@/lib/config/feature-flags', () => ({
  isCoursewareReferenceEnabled: () => mocks.coursewareReferenceEnabled,
}));

import {
  PlaybackChromeRoot,
  type PlaybackChromeRootHandle,
} from '@/components/edit/PlaybackChromeRoot';
import { emitQuizReviewed } from '@/lib/classroom/quiz-reviewed';

describe('PlaybackChromeRoot element-reference ownership', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.whiteboardOpen = false;
    mocks.runtimeProjection = null;
    stageState.stage.whiteboard = [];
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValue(undefined);
    mocks.roundtableProps = undefined;
    mocks.canvasProps = undefined;
    mocks.coursewareReferenceEnabled = true;
    mocks.topicActive = false;
    mocks.engineMode = 'idle';
    mocks.engineOptions = undefined;
    mocks.startLecture.mockReset();
    mocks.startLecture.mockResolvedValue('lecture-1');
    mocks.endSession.mockReset();
    mocks.endSession.mockResolvedValue(undefined);
    mocks.engineStop.mockReset();
    mocks.enginePause.mockReset();
    mocks.sendFrameMessage.mockReset();
    mocks.hiddenFrameMessage.mockReset();
    mocks.engineStart.mockReset();
    mocks.engineContinuePlayback.mockReset();
    mocks.handleUserInterrupt.mockReset();
    mocks.ttsCleanup.mockReset();
    mocks.endActiveSession.mockReset();
    mocks.endActiveSession.mockResolvedValue(undefined);
    mocks.chatAreaProps = undefined;
    stageState.scenes = [scene, secondScene];
    stageState.currentSceneId = scene.id;
    stageState.setCurrentSceneId.mockClear();
    settingsState.autoPlayLecture = false;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function click(testId: string) {
    act(() => {
      container
        .querySelector(`[data-testid="${testId}"]`)!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  }

  async function renderOwner(props: Record<string, unknown> = {}) {
    await act(async () => {
      root.render(createElement(PlaybackChromeRoot, props));
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function rerenderOwner() {
    await act(async () => {
      root.render(createElement(PlaybackChromeRoot));
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it.each([false, true])(
    'opens course completion only if the learner stays on the quiz (stays: %s)',
    async (stays) => {
      vi.useFakeTimers();
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      stageState.scenes = stays ? [quizScene] : [quizScene, secondScene];
      stageState.currentSceneId = quizScene.id;

      try {
        await renderOwner();
        act(() => emitQuizReviewed(quizScene.id));

        if (!stays) {
          await act(async () => {
            (mocks.roundtableProps?.onNextSlide as () => void)();
          });
          expect(stageState.currentSceneId).toBe(secondScene.id);
          await rerenderOwner();
        }

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1500);
        });
        expect(Boolean(container.querySelector('[data-testid="course-end"]'))).toBe(stays);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('pauses playing narration when frame HTML media starts', async () => {
    mocks.engineMode = 'playing';
    const ownerRef = createRef<PlaybackChromeRootHandle>();
    await renderOwner({ ref: ownerRef });
    act(() => ownerRef.current?.pauseForInteractiveMedia());
    expect(mocks.enginePause).toHaveBeenCalledOnce();
    expect(mocks.sendFrameMessage).not.toHaveBeenCalled();
    mocks.engineMode = 'paused';
    act(() => ownerRef.current?.pauseForInteractiveMedia());
    expect(mocks.enginePause).toHaveBeenCalledOnce();
  });

  it('pauses playing narration, not the sound, when the speaker of a slide starts', async () => {
    mocks.engineMode = 'playing';
    await renderOwner();
    const audio = document.createElement('audio');
    audio.pause = vi.fn();
    container.querySelector('[data-playback-stage]')!.append(audio);
    act(() => void audio.dispatchEvent(new Event('play')));
    expect(mocks.enginePause).toHaveBeenCalledOnce();
    expect(audio.pause).not.toHaveBeenCalled();
  });

  it.each(['video', 'audio'] as const)(
    'pauses manual slide %s and the active frame on classroom pause',
    async (tag) => {
      mocks.engineMode = 'playing';
      await renderOwner();
      const media = document.createElement(tag);
      Object.defineProperty(media, 'paused', { value: false });
      media.pause = vi.fn();
      container.querySelector('[data-playback-stage]')!.append(media);

      await act(async () => {
        await (mocks.roundtableProps!.onPlayPause as () => Promise<void>)();
      });

      expect(mocks.enginePause).toHaveBeenCalledOnce();
      expect(media.pause).toHaveBeenCalledOnce();
      expect(mocks.sendFrameMessage).toHaveBeenCalledWith('maic:media:control:v1', {});
      expect(mocks.hiddenFrameMessage).not.toHaveBeenCalled();
    },
  );

  it('pauses the sound of a slide when a question is sent before the lecture has started', async () => {
    mocks.engineMode = 'idle';
    await renderOwner();
    const audio = document.createElement('audio');
    Object.defineProperty(audio, 'paused', { value: false });
    audio.pause = vi.fn();
    container.querySelector('[data-playback-stage]')!.append(audio);
    const send = mocks.roundtableProps!.onMessageSend as (message: string) => void;
    await act(async () => send('Why?'));
    expect(audio.pause).toHaveBeenCalledOnce();
  });

  it('notifies only the current frame before speech without awaiting a reply', async () => {
    mocks.sendFrameMessage.mockReturnValue(new Promise(() => {}));
    await renderOwner();
    expect(mocks.engineOptions!.beforeSpeech!()).toBeUndefined();
    expect(mocks.sendFrameMessage).toHaveBeenCalledWith('maic:media:control:v1', {});
    expect(mocks.hiddenFrameMessage).not.toHaveBeenCalled();
  });

  it('selects the stage snapshot whiteboard and sends an identity-only reference', async () => {
    const board = {
      id: 'board',
      viewportSize: 1000,
      viewportRatio: 0.5625,
      elements: [textElement as import('@openmaic/dsl').PPTElement],
    };
    mocks.whiteboardOpen = true;
    stageState.stage.whiteboard = [board];
    await renderOwner();
    expect(mocks.roundtableProps?.canPickSlideElement).toBe(true);
    click('toggle-pick');
    act(() =>
      (mocks.canvasProps?.onPickWhiteboardElement as (element: unknown) => void)(textElement),
    );
    expect(mocks.canvasProps?.elementPickActive).toBe(false);
    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
      'whiteboard.title · Text · First grounded fact',
    );
    expect((mocks.roundtableProps?.canSendMessage as () => boolean)()).toBe(true);
    click('send');
    expect(mocks.sendMessage.mock.calls[0][1].elementReference).toEqual({
      kind: 'whiteboard_element',
      whiteboardId: 'board',
      elementId: 'text-1',
    });
    act(() =>
      mocks.sendMessage.mock.calls[0][1].onResponseAccepted(
        new Response('', { headers: { 'X-OpenMAIC-Element-Reference-Accepted': '1' } }),
      ),
    );
    expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();
  });

  it.each([false, true])(
    'disables selection under runtime authority (already armed: %s)',
    async (alreadyArmed) => {
      const board = {
        id: 'board',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        elements: [textElement as import('@openmaic/dsl').PPTElement],
      };
      mocks.whiteboardOpen = true;
      stageState.stage.whiteboard = [board];
      if (alreadyArmed) {
        await renderOwner();
        click('toggle-pick');
        expect(mocks.canvasProps?.elementPickActive).toBe(true);
      }
      mocks.runtimeProjection = { stageId: 'stage-1', lastSeq: 7, whiteboard: board };
      await renderOwner();
      expect(mocks.roundtableProps?.canPickSlideElement).toBe(false);
      click('toggle-pick');
      expect(mocks.canvasProps?.elementPickActive).toBe(false);
      act(() =>
        (mocks.canvasProps?.onPickWhiteboardElement as (element: unknown) => void)(textElement),
      );
      expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();
    },
  );

  it('keeps a stale whiteboard selection visible and blocks sending until reselected or removed', async () => {
    mocks.whiteboardOpen = true;
    stageState.stage.whiteboard = [
      {
        id: 'board',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        elements: [textElement as import('@openmaic/dsl').PPTElement],
      },
    ];
    await renderOwner();
    click('toggle-pick');
    act(() =>
      (mocks.canvasProps?.onPickWhiteboardElement as (element: unknown) => void)(textElement),
    );
    stageState.stage.whiteboard[0].elements = [];
    await rerenderOwner();
    expect((mocks.roundtableProps?.canSendMessage as () => boolean)()).toBe(false);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="owner-pill"]')).not.toBeNull();
    act(() => (mocks.roundtableProps?.onClearElementReference as () => void)());
    expect((mocks.roundtableProps?.canSendMessage as () => boolean)()).toBe(true);
  });

  it('does not clear a slide draft merely because the whiteboard opens', async () => {
    await renderOwner();
    click('toggle-pick');
    click('pick-text');
    mocks.whiteboardOpen = true;
    await rerenderOwner();
    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain('Page 1');
  });

  describe('whiteboard transitions end an armed picker', () => {
    const pickableBoard = () => ({
      id: 'board',
      viewportSize: 1000,
      viewportRatio: 0.5625,
      elements: [textElement as import('@openmaic/dsl').PPTElement],
    });

    it.each([
      ['manual close', true, 'toggle'],
      ['manual open', false, 'toggle'],
      ['automatic close', true, 'store'],
      ['automatic open', false, 'store'],
    ] as const)('%s', async (_label, startsOpen, trigger) => {
      stageState.stage.whiteboard = [pickableBoard()];
      mocks.whiteboardOpen = startsOpen;
      await renderOwner();
      click('toggle-pick');
      expect(mocks.canvasProps?.elementPickActive).toBe(true);

      if (trigger === 'toggle') {
        act(() => (mocks.canvasProps?.onWhiteboardClose as () => void)());
      } else {
        mocks.whiteboardOpen = !startsOpen;
      }
      await rerenderOwner();

      expect(mocks.whiteboardOpen).toBe(!startsOpen);
      // The destination surface is pickable, so only the transition cancels.
      expect(mocks.roundtableProps?.canPickSlideElement).toBe(true);
      expect(mocks.canvasProps?.elementPickActive).toBe(false);
    });

    it('keeps an armed picker across re-renders without a transition', async () => {
      stageState.stage.whiteboard = [pickableBoard()];
      await renderOwner();
      click('toggle-pick');
      await rerenderOwner();
      expect(mocks.canvasProps?.elementPickActive).toBe(true);
    });

    it('keeps a selected whiteboard draft when the whiteboard closes', async () => {
      stageState.stage.whiteboard = [pickableBoard()];
      mocks.whiteboardOpen = true;
      await renderOwner();
      click('toggle-pick');
      act(() =>
        (mocks.canvasProps?.onPickWhiteboardElement as (element: unknown) => void)(textElement),
      );
      mocks.whiteboardOpen = false;
      await rerenderOwner();
      expect(mocks.canvasProps?.elementPickActive).toBe(false);
      expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
        'whiteboard.title · Text · First grounded fact',
      );
    });
  });

  it('owns pick state, freezes one request snapshot, and clears only on an accepted receipt', async () => {
    await renderOwner();

    click('toggle-pick');
    expect(mocks.canvasProps?.elementPickActive).toBe(true);
    click('pick-text');
    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
      'Page 1 · Text · First grounded fact',
    );

    click('send');
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    const [, options] = mocks.sendMessage.mock.calls[0] as [
      string,
      { elementReference: unknown; onResponseAccepted: (response: Response) => void },
    ];
    expect(options.elementReference).toEqual({
      kind: 'slide_element',
      sceneId: 'scene-1',
      elementId: 'text-1',
    });
    act(() =>
      options.onResponseAccepted(
        new Response(null, { headers: { 'X-OpenMAIC-Element-Reference-Accepted': '1' } }),
      ),
    );
    expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();
  });

  it('consumes one PPT picker arm synchronously and rejects a stale second pick', async () => {
    await renderOwner();
    click('toggle-pick');

    act(() => {
      const onPickElement = mocks.canvasProps?.onPickElement as (element: unknown) => void;
      onPickElement(textElement);
      onPickElement(shapeElement);
    });

    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
      'Page 1 · Text · First grounded fact',
    );
    click('send');
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'Explain this',
      expect.objectContaining({
        elementReference: {
          kind: 'slide_element',
          sceneId: 'scene-1',
          elementId: 'text-1',
        },
      }),
    );
  });

  it('keeps a newer owner draft when an older request receipt arrives', async () => {
    await renderOwner();
    click('toggle-pick');
    click('pick-text');
    click('send');
    const [, options] = mocks.sendMessage.mock.calls[0] as [
      string,
      { onResponseAccepted: (response: Response) => void },
    ];

    click('toggle-pick');
    act(() => {
      (mocks.canvasProps?.onPickElement as (element: unknown) => void)(shapeElement);
    });
    act(() =>
      options.onResponseAccepted(
        new Response(null, { headers: { 'X-OpenMAIC-Element-Reference-Accepted': '1' } }),
      ),
    );

    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
      'Page 1 · Shape · No text',
    );
  });

  it.each(['idle', 'playing', 'paused'] as const)(
    'forwards speech attribution once in %s mode without leaking it into the next text send',
    async (mode) => {
      mocks.engineMode = mode;
      await renderOwner();
      const speech = { inputSource: 'speech', transcriptionCallIds: ['first', 'second'] };
      const send = mocks.roundtableProps?.onMessageSend as (
        text: string,
        attribution?: typeof speech,
      ) => Promise<void>;
      await act(async () => send('Spoken question', speech));
      expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith('Spoken question', speech);
      expect(mocks.handleUserInterrupt).toHaveBeenCalledTimes(mode === 'idle' ? 0 : 1);
      click('send');
      expect(mocks.sendMessage).toHaveBeenLastCalledWith('Explain this', undefined);
    },
  );

  it.each(['playing', 'paused'] as const)(
    'freezes the draft through the synchronous %s interrupt bridge and sends exactly once',
    async (mode) => {
      mocks.engineMode = mode;
      await renderOwner();
      expect(mocks.roundtableProps?.engineMode).toBe(mode);

      click('toggle-pick');
      click('pick-text');
      click('send');

      expect(mocks.handleUserInterrupt).toHaveBeenCalledOnce();
      expect(mocks.handleUserInterrupt).toHaveBeenCalledWith('Explain this');
      expect(mocks.sendMessage).toHaveBeenCalledOnce();
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        'Explain this',
        expect.objectContaining({
          elementReference: {
            kind: 'slide_element',
            sceneId: 'scene-1',
            elementId: 'text-1',
          },
        }),
      );
    },
  );

  it('keeps Pi messaging available while the independent reference gate clears its UI state', async () => {
    await renderOwner();
    click('toggle-pick');
    click('pick-text');
    expect(container.querySelector('[data-testid="owner-pill"]')).not.toBeNull();

    mocks.coursewareReferenceEnabled = false;
    await rerenderOwner();

    expect(mocks.roundtableProps).toMatchObject({
      showElementReference: false,
      canPickSlideElement: false,
      elementPickActive: false,
    });
    expect(container.querySelector('[data-testid="toggle-pick"]')).toBeNull();
    expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();

    click('send');
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(mocks.sendMessage).toHaveBeenCalledWith('Explain this', undefined);
  });

  it('owns an Interactive identity delivered through the Stage sibling seam', async () => {
    stageState.scenes = [interactiveScene];
    stageState.currentSceneId = interactiveScene.id;
    const pickerStates: unknown[] = [];
    const ownerRef = createRef<PlaybackChromeRootHandle>();
    await renderOwner({
      ref: ownerRef,
      onInteractivePickerChange: (state: unknown) => pickerStates.push(state),
    });

    expect(mocks.roundtableProps).toMatchObject({
      showElementReference: true,
      canPickSlideElement: true,
    });
    click('toggle-pick');
    expect(pickerStates).toContainEqual({
      sceneId: interactiveScene.id,
      active: true,
      selectedSelector: undefined,
    });

    act(() => {
      expect(
        ownerRef.current?.acceptInteractivePick({
          sceneId: interactiveScene.id,
          selector: '#angle-slider',
        }),
      ).toBe(true);
      expect(
        ownerRef.current?.acceptInteractivePick({
          sceneId: interactiveScene.id,
          selector: '#stale-second-pick',
        }),
      ).toBe(false);
    });
    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
      'Page 1 · Interactive · #angle-slider',
    );
    expect(pickerStates).toContainEqual({
      sceneId: interactiveScene.id,
      active: false,
      selectedSelector: '#angle-slider',
    });

    click('send');
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'Explain this',
      expect.objectContaining({
        elementReference: {
          kind: 'interactive_component',
          sceneId: interactiveScene.id,
          selector: '#angle-slider',
        },
      }),
    );
    const [, options] = mocks.sendMessage.mock.calls[0] as [
      string,
      { onResponseAccepted: (response: Response) => void },
    ];
    act(() =>
      options.onResponseAccepted(
        new Response(null, { headers: { 'X-OpenMAIC-Element-Reference-Accepted': '1' } }),
      ),
    );
    expect(pickerStates.at(-1)).toEqual({
      sceneId: interactiveScene.id,
      active: false,
      selectedSelector: undefined,
    });
  });

  it('rejects an Interactive pick synchronously after the owner cancels', async () => {
    stageState.scenes = [interactiveScene];
    stageState.currentSceneId = interactiveScene.id;
    const ownerRef = createRef<PlaybackChromeRootHandle>();
    await renderOwner({ ref: ownerRef });

    click('toggle-pick');
    act(() => {
      ownerRef.current?.cancelElementPick();
      expect(
        ownerRef.current?.acceptInteractivePick({
          sceneId: interactiveScene.id,
          selector: '#stale-after-cancel',
        }),
      ).toBe(false);
    });

    expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();
  });

  it('cancels an armed Interactive picker with Escape from playback chrome', async () => {
    stageState.scenes = [interactiveScene];
    stageState.currentSceneId = interactiveScene.id;
    const pickerStates: unknown[] = [];
    const ownerRef = createRef<PlaybackChromeRootHandle>();
    await renderOwner({
      ref: ownerRef,
      onInteractivePickerChange: (state: unknown) => pickerStates.push(state),
    });

    click('toggle-pick');
    expect(pickerStates.at(-1)).toEqual({
      sceneId: interactiveScene.id,
      active: true,
      selectedSelector: undefined,
    });

    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => window.dispatchEvent(escape));

    expect(escape.defaultPrevented).toBe(true);
    expect(pickerStates.at(-1)).toEqual({
      sceneId: interactiveScene.id,
      active: false,
      selectedSelector: undefined,
    });
    expect(
      ownerRef.current?.acceptInteractivePick({
        sceneId: interactiveScene.id,
        selector: '#stale-after-escape',
      }),
    ).toBe(false);
  });

  it('leaves the arrow keys to a focused video', async () => {
    settingsState.setTTSVolume.mockClear();
    await renderOwner();
    const video = document.createElement('video');
    container.appendChild(video);

    for (const key of ['ArrowUp', 'ArrowDown']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      act(() => {
        video.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(settingsState.setTTSVolume).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
      );
    });
    expect(settingsState.setTTSVolume).toHaveBeenCalledTimes(1);
  });

  it('freezes one Interactive identity for exactly one send and preserves it without a receipt', async () => {
    stageState.scenes = [interactiveScene];
    stageState.currentSceneId = interactiveScene.id;
    const ownerRef = createRef<PlaybackChromeRootHandle>();
    await renderOwner({ ref: ownerRef });

    click('toggle-pick');
    act(() => {
      ownerRef.current?.acceptInteractivePick({
        sceneId: interactiveScene.id,
        selector: '#angle-slider',
      });
    });
    click('send');

    expect(mocks.handleUserInterrupt).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    const [, options] = mocks.sendMessage.mock.calls[0] as [
      string,
      {
        elementReference: unknown;
        onResponseAccepted: (response: Response) => void;
      },
    ];
    expect(options.elementReference).toEqual({
      kind: 'interactive_component',
      sceneId: interactiveScene.id,
      selector: '#angle-slider',
    });
    act(() => options.onResponseAccepted(new Response(null)));
    expect(container.querySelector('[data-testid="owner-pill"]')?.textContent).toContain(
      '#angle-slider',
    );
  });

  it('clears the owner draft after manual scene navigation settles', async () => {
    await renderOwner();
    click('toggle-pick');
    click('pick-text');
    expect(container.querySelector('[data-testid="owner-pill"]')).not.toBeNull();

    act(() => {
      (mocks.roundtableProps?.onNextSlide as (() => void) | undefined)?.();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stageState.setCurrentSceneId).toHaveBeenCalledWith(secondScene.id);

    await rerenderOwner();
    expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();

    click('send');
    expect(mocks.sendMessage).toHaveBeenCalledWith('Explain this', undefined);
  });

  it('keeps the owner draft while a gated scene navigation has not settled', async () => {
    mocks.topicActive = true;
    await renderOwner();
    click('toggle-pick');
    click('pick-text');

    act(() => {
      (mocks.roundtableProps?.onNextSlide as (() => void) | undefined)?.();
    });

    expect(stageState.setCurrentSceneId).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="owner-pill"]')).not.toBeNull();
  });

  it('primes on microphone activation and after clearing the previous turn on send', async () => {
    await renderOwner();
    mocks.prime.mockClear();
    const activate = mocks.roundtableProps?.onUserInputActivity as (kind: string) => void;
    act(() => activate('text_input'));
    expect(mocks.prime).not.toHaveBeenCalled();
    act(() => activate('recording_start'));
    expect(mocks.prime).toHaveBeenCalledOnce();
    mocks.prime.mockClear();
    mocks.ttsCleanup.mockClear();
    click('send');
    expect(mocks.ttsCleanup).toHaveBeenCalledWith('new_message');
    expect(mocks.ttsCleanup).toHaveBeenCalledBefore(mocks.prime);
    expect(mocks.prime).toHaveBeenCalledBefore(mocks.sendMessage);
  });

  describe('discussion speech cleanup', () => {
    it('stops speech when a live session fails', async () => {
      await renderOwner();
      mocks.ttsCleanup.mockClear();
      act(() => (mocks.chatAreaProps?.onLiveSessionError as () => void)());
      expect(mocks.ttsCleanup).toHaveBeenCalledOnce();
    });

    it('lets the chat area stop speech as soon as a stop is accepted', async () => {
      await renderOwner();
      expect(mocks.chatAreaProps?.onLiveSessionStopping).toBe(mocks.ttsCleanup);
    });

    it('stops speech before waiting for the session to end on a scene switch', async () => {
      await renderOwner();
      mocks.ttsCleanup.mockClear();
      mocks.endActiveSession.mockClear();
      stageState.currentSceneId = secondScene.id;
      await rerenderOwner();
      expect(mocks.endActiveSession).toHaveBeenCalledWith({ source: 'scene_switch' });
      expect(mocks.ttsCleanup.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.endActiveSession.mock.invocationCallOrder[0],
      );
    });

    it('stops speech before waiting for the session to end on teardown', async () => {
      const ref: { current: { teardown: () => Promise<void> } | null } = { current: null };
      await renderOwner({ ref });
      mocks.ttsCleanup.mockClear();
      mocks.endActiveSession.mockClear();
      await act(async () => ref.current!.teardown());
      expect(mocks.endActiveSession).toHaveBeenCalledOnce();
      expect(mocks.ttsCleanup.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.endActiveSession.mock.invocationCallOrder[0],
      );
    });
  });

  it('stops the previous engine when switching to a non-playable scene', async () => {
    await renderOwner();
    expect(mocks.engineStop).not.toHaveBeenCalled();
    const previousEngineOptions = mocks.engineOptions;

    stageState.scenes = [scene, interactiveScene];
    stageState.currentSceneId = interactiveScene.id;
    await rerenderOwner();

    expect(mocks.engineStop).toHaveBeenCalledOnce();
    act(() => previousEngineOptions?.onProgress?.({ actionIndex: 1, sceneId: scene.id }));
    expect(mocks.roundtableProps?.currentActionIndex).toBe(0);
  });

  it('does not resume manual playback after its engine is superseded', async () => {
    let resolveStartLecture!: (sessionId: string) => void;
    mocks.startLecture.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveStartLecture = resolve;
      }),
    );
    await renderOwner();
    const onPlayPause = mocks.roundtableProps?.onPlayPause as () => Promise<void>;

    let playPromise!: Promise<void>;
    act(() => {
      playPromise = onPlayPause();
    });
    stageState.scenes = [scene, interactiveScene];
    stageState.currentSceneId = interactiveScene.id;
    await rerenderOwner();

    await act(async () => {
      resolveStartLecture('stale-lecture');
      await playPromise;
    });

    expect(mocks.engineContinuePlayback).not.toHaveBeenCalled();
    expect(mocks.endSession).toHaveBeenCalledWith('stale-lecture');
  });

  it('does not auto-start playback after its engine is superseded', async () => {
    vi.useFakeTimers();
    settingsState.autoPlayLecture = true;
    try {
      await renderOwner();
      act(() => mocks.engineOptions?.onComplete?.());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });

      let resolveStartLecture!: (sessionId: string) => void;
      mocks.startLecture.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          resolveStartLecture = resolve;
        }),
      );
      await rerenderOwner();

      stageState.scenes = [scene, secondScene, interactiveScene];
      stageState.currentSceneId = interactiveScene.id;
      await rerenderOwner();

      await act(async () => {
        resolveStartLecture('stale-auto-lecture');
        await Promise.resolve();
      });

      expect(mocks.engineStart).not.toHaveBeenCalled();
      expect(mocks.endSession).toHaveBeenCalledWith('stale-auto-lecture');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the owner draft after automatic playback advances the scene', async () => {
    vi.useFakeTimers();
    settingsState.autoPlayLecture = true;
    try {
      await renderOwner();
      click('toggle-pick');
      click('pick-text');
      expect(container.querySelector('[data-testid="owner-pill"]')).not.toBeNull();

      act(() => mocks.engineOptions?.onComplete?.());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(stageState.setCurrentSceneId).toHaveBeenCalledWith(secondScene.id);

      await rerenderOwner();
      expect(container.querySelector('[data-testid="owner-pill"]')).toBeNull();

      click('send');
      expect(mocks.sendMessage).toHaveBeenCalledWith('Explain this', undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});
