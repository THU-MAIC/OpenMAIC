// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { onTestFinished, afterEach, expect, it, vi } from 'vitest';
import type { NarrationProgress, NarrationTarget } from '@/lib/pbl/v3/narration';
import type { ReplyDisplayCursor } from '@/lib/pbl/v3/conversation';
import type { LearningSnapshot } from '@/lib/pbl/v3/event-stream';
import type { LearningView } from '@/lib/pbl/v3/types';
import { sandboxErrorMessage } from '@/lib/sandbox/error-message';
import type { AudioIndicatorState } from '@/components/roundtable/audio-indicator';

const mocks = vi.hoisted(() => ({
  t: (key: string, values?: Record<string, unknown>) =>
    key === 'pblV3.testResult.count'
      ? `${values?.passed}/${values?.total} passed`
      : key === 'pblV3.testResult.hints.evidenceRetry'
        ? `${key} ${values?.check}`
        : key,
  stream: 'connected',
  renderCompanion: false,
  renderTranscript: false,
  useRealNarration: false,
  voiceEnded: false,
  audio: (_agent: string | null, _state: AudioIndicatorState) => {},
  speak: vi.fn(),
  narrationFailed: false,
  narrationPlaying: false,
  retryNarration: vi.fn(),
  pauseNarration: vi.fn(),
  dirty: (_dirty: boolean) => {},
  receive: (_snapshot: LearningSnapshot) => {},
  board: (_show: boolean) => {},
  point: (_target: NarrationTarget | null, _cue?: string) => {},
  canPointAt: (_target: NarrationTarget, _cue: string): boolean => false,
  showCodeLine: (_visible: boolean) => {},
  // The companion reports how far the telling of the live reply has got.
  told: (_told: NarrationProgress | null) => {},
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: mocks.t, locale: 'en-US' }) }));
vi.mock('@/lib/workbench/use-skill-chip-names', () => ({ useSkillChipNames: () => new Map() }));
vi.mock('@/lib/hooks/use-theme', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/lib/store/stage', () => ({ useStageStore: () => 'stage' }));
vi.mock('@/components/scene-renderers/pbl/v3/activity-provider', () => ({
  usePblActivityGeneration: () => 1,
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-learning-stream', () => ({
  useLearningStream: (_id: string, receive: typeof mocks.receive) => {
    mocks.receive = receive;
    return { status: mocks.stream };
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/workspace-frame', () => ({
  WorkspaceFrame: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-split', () => ({
  WorkbenchSplit: ({
    overlay,
    assistant,
    showAssistant,
    workspace,
    application,
    assistantWindow,
    floatingFace,
    hasFaceFooter,
  }: {
    hasFaceFooter?: boolean;
    assistantWindow?: boolean;
    floatingFace?: ReactNode;
    overlay?: ReactNode;
    assistant: ReactNode;
    showAssistant: boolean;
    workspace: ReactNode;
    application?: ReactNode;
  }) =>
    createElement(
      'div',
      { 'data-face-footer': hasFaceFooter },
      overlay,
      assistantWindow && floatingFace,
      (!mocks.renderCompanion || showAssistant) && assistant,
      workspace,
      application,
    ),
}));
vi.mock('@/components/scene-renderers/pbl/v3/companion-layer', async (importOriginal) => {
  const { CompanionLayer } =
    await importOriginal<typeof import('@/components/scene-renderers/pbl/v3/companion-layer')>();
  return {
    CompanionLayer: (props: Parameters<typeof CompanionLayer>[0]) => {
      mocks.told = props.onTold ?? (() => {});
      return mocks.renderCompanion ? createElement(CompanionLayer, props) : null;
    },
  };
});
vi.mock('@/lib/hooks/use-discussion-tts', () => ({
  useDiscussionTTS: ({ onAudioStateChange }: { onAudioStateChange: typeof mocks.audio }) => {
    mocks.audio = onAudioStateChange;
    return {
      cleanup: () => {},
      pause: () => mocks.audio(null, 'idle'),
      resume: () => mocks.audio(null, 'playing'),
      handleSegmentSealed: mocks.speak,
      shouldHold: () => ({ holding: !mocks.voiceEnded, segmentDone: 0 }),
    };
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-narration', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/components/scene-renderers/pbl/v3/use-narration')>();
  type LessonProps = Parameters<typeof original.Narrated>[0];
  return {
    Narrated: (props: LessonProps) => {
      if (mocks.useRealNarration) return createElement(original.Narrated, props);
      const { children, onBoard, onPoint, journey } = props;
      mocks.board = onBoard!;
      mocks.point = onPoint!;
      mocks.canPointAt = props.canPointAt!;
      const failed = journey === 'four-stage' && mocks.narrationFailed;
      const render = children as (narration: object) => ReactNode;
      return render({
        beginRetry: () => () => {},
        beginQuestion: () => () => {},
        canPause: mocks.narrationPlaying,
        canPauseReading: mocks.narrationPlaying,
        audioPaused: !!failed,
        toggleAudioPause: mocks.pauseNarration,
        playing: !!failed || mocks.narrationPlaying,
        paused: !!failed,
        failedNarration: failed ? { messageId: 'reply' } : null,
        retryNarration: mocks.retryNarration,
        togglePause: mocks.pauseNarration,
        tools: [],
      });
    },
  };
});
vi.mock('@/components/scene-renderers/pbl/v3/narration-bubble', () => ({
  NarrationBubble: () => null,
}));
vi.mock('@/components/whiteboard/whiteboard-canvas', () => ({ WhiteboardCanvas: () => null }));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-panel', () => ({
  LearningWorkbenchPanel: ({
    onDirtyChange,
    pointer,
    onPointerVisibility,
  }: Parameters<
    typeof import('@/components/scene-renderers/pbl/v3/workbench-panel').LearningWorkbenchPanel
  >[0]) => {
    mocks.dirty = onDirtyChange;
    mocks.showCodeLine = (visible) => {
      if (pointer) onPointerVisibility?.(pointer, visible);
    };
    return null;
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/learning-panels', () => ({
  LearningPanels: () => null,
}));
vi.mock('@/components/scene-renderers/pbl/v3/conversation-scroll', () => ({
  ConversationViewport: ({ children }: { children: ReactNode }) =>
    createElement('div', { role: 'log' }, children),
}));
vi.mock('@/components/scene-renderers/pbl/v3/conversation', async (importOriginal) => {
  const { LearningConversation } =
    await importOriginal<typeof import('@/components/scene-renderers/pbl/v3/conversation')>();
  return {
    LearningConversation: (props: Parameters<typeof LearningConversation>[0]) =>
      mocks.renderTranscript ? createElement(LearningConversation, props) : null,
  };
});
import { PBLV3Workspace } from '@/components/scene-renderers/pbl/v3/workspace';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;
let sequence = 0;
let commands: {
  id: string;
  type: string;
  evaluationId?: string;
  displayCursor?: ReplyDisplayCursor;
}[];
function study(extra: Partial<LearningView> = {}) {
  return {
    id: `exit-${sequence++}`,
    revision: 1,
    state: {
      status: 'waiting_for_student',
      milestones: [{ milestoneId: 'first', status: 'active' }],
      position: { milestoneId: 'first', milestoneIndex: 0, stageIndex: 2 },
      collected: { first: { decisions: [], openedStages: [2] } },
    },
    environment: { ready: true },
    stage: { kind: 'produce', agent: 'coder', writes: 'code' },
    role: 'coder',
    milestones: [
      { id: 'first', title: 'First', stages: ['teaching', 'dialogue', 'code', 'tests'] },
    ],
    actions: ['chat', 'edit', 'next'],
    busy: false,
    decisions: [],
    questions: [],
    messages: [],
    files: [],
    conversation: [],
    roleRun: null,
    evaluation: null,
    ...extra,
  } as unknown as LearningView;
}
/**
 * The server holds `view`. Its selected command can be held pending or refused.
 */
async function mount(
  view: LearningView,
  refuse?: string,
  hold?: Promise<void>,
  commandType = 'next',
) {
  commands = [];
  const response = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/agent/skills') return response([]);
      if (url.startsWith('/api/pbl/v3/report?'))
        return response({
          studyId: view.id,
          project: { title: 'Project' },
          milestones: [],
          evidence: [],
          conversations: [],
        });
      if (!init?.body) return response(view);
      const body = JSON.parse(String(init.body));
      if (url === '/api/pbl/v3/application') {
        const observedAt = new Date().toISOString();
        const preview = {
          url: 'https://preview.example/__openmaic_preview#example',
          expiresAt: Date.now() + 300_000,
        };
        if (body.action === 'frontend') return response({ state: 'stopped', observedAt, preview });
        return response({
          state: 'running',
          runId: 'd80a1cf5-b40c-4e9c-a0e2-fbd65630b2cc',
          observedAt,
          httpStatus: 200,
          sourceChanged: false,
          ...(body.action !== 'status' && !view.application?.standaloneFrontend && { preview }),
        });
      }
      if (body.action === 'open') return response(view);
      commands.push(body.command);
      if (body.command.type === commandType) await hold;
      if (body.command.type === commandType && refuse)
        return response(
          { error: { code: 'SANDBOX_CONFLICT', reason: refuse, message: 'Refused.' } },
          409,
        );
      return response({ view });
    }),
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(PBLV3Workspace, { sceneId: 'scene' })));
}
async function openTaskDrawer() {
  const toggle = container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle.click());
  const drawer = container.querySelector<HTMLElement>('.pbl-task-drawer')!;
  expect(document.activeElement).toBe(drawer);
  return drawer;
}
const bar = () => container.querySelector('[data-testid="pbl-advance-bar"]');
const exit = () => bar()?.querySelector('button') ?? null;
const publish = (view: LearningView) => act(async () => mocks.receive({ view, workbench: null }));
async function showRunningPreview(view: LearningView) {
  await act(async () =>
    mocks.receive({
      view,
      workbench: {
        environmentId: view.environmentId!,
        epoch: 0,
        revision: view.revision,
        canEdit: false,
        canManageFiles: false,
        canRun: false,
        planning: false,
        commands: [],
        terminals: [],
      },
    }),
  );
  const frame = container.querySelector<HTMLIFrameElement>(
    '[data-testid="pbl-application-panel"] iframe',
  )!;
  await act(async () =>
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: new URL(frame.src).origin,
        source: frame.contentWindow,
        data: { type: 'openmaic-preview-ready' },
      }),
    ),
  );
  // jsdom has no hit-testing or layout. This preview occupies the measured 400 x 320 box.
  vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 320));
  const previousHitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: vi.fn(() => [frame]),
  });
  onTestFinished(() => {
    if (previousHitTest) Object.defineProperty(document, 'elementsFromPoint', previousHitTest);
    else Reflect.deleteProperty(document, 'elementsFromPoint');
  });
  expect(frame.hasAttribute('inert')).toBe(false);
  return frame;
}
function sendPreviewRect(
  frame: HTMLIFrameElement,
  requestId: number,
  rect: { x: number; y: number; width: number; height: number } | null,
) {
  return act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: new URL(frame.src).origin,
        data: {
          type: 'openmaic-preview-rect',
          requestId,
          rect,
          viewport: { width: 400, height: 320 },
        },
      }),
    );
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  mocks.stream = 'connected';
  mocks.renderCompanion = false;
  mocks.renderTranscript = false;
  mocks.narrationFailed = false;
  mocks.narrationPlaying = false;
  mocks.useRealNarration = false;
  mocks.voiceEnded = false;
  mocks.speak.mockClear();
  mocks.retryNarration.mockClear();
  mocks.pauseNarration.mockClear();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

it('holds the exit in the pane until the companion has told the reply that opened it', async () => {
  await mount(study({ explainBoard: { whiteboard: null, lastSeq: null } }));
  // The server already allows the exit, but the reply is only part told.
  await act(async () => mocks.told({ id: 'reply', part: 0, said: 0.4 }));
  expect(bar()).toBeNull();
  expect(container.textContent).toContain('pblV3.journey.hints.code');
  await act(async () => mocks.told(null));
  expect(exit()!.disabled).toBe(false);
  await act(async () => exit()!.click());
  expect(commands.map((command) => command.type)).toEqual(['next']);
});

it('holds the exit in the pane while the companion is still producing a reply', async () => {
  await mount(study({ explainBoard: { whiteboard: null, lastSeq: null }, busy: true }));
  expect(bar()).toBeNull();
});

it('shows the exit as soon as the server allows it where no companion tells the reply', async () => {
  await mount(study());
  expect(exit()!.disabled).toBe(false);
});

it.each([
  ['a later step follows', ['teaching', 'dialogue', 'code', 'tests'], 'next'],
  ['the project ends here', ['teaching', 'dialogue', 'code'], 'finish'],
] as const)('says what the exit is doing while it is on its way: %s', async (_, stages, action) => {
  let answer = () => {};
  const hold = new Promise<void>((resolve) => {
    answer = () => resolve();
  });
  await mount(
    study({ milestones: [{ id: 'first', title: 'First', optional: false, stages: [...stages] }] }),
    undefined,
    hold,
  );
  await act(async () => exit()!.click());
  expect(
    container.querySelector('[data-testid="pbl-pending-action"]')!.getAttribute('data-action'),
  ).toBe(action);
  expect(container.textContent).toContain(`pblV3.pendingActions.${action}`);
  await act(async () => answer());
  expect(container.querySelector('[data-testid="pbl-pending-action"]')).toBeNull();
});

it.each(['PBL_EXIT_ARTIFACT_UNCHANGED', 'PBL_EXIT_PLAN_CHANGED', 'PBL_EXIT_BUILD_REQUIRED'])(
  'tells the learner why the exit was refused and leaves it there to use again (%s)',
  async (reason) => {
    await mount(study(), reason);
    await act(async () => exit()!.click());
    const alert = container.querySelector('[role="alert"]')!;
    const message = sandboxErrorMessage({ reason });
    // Each refusal has its own words, not the generic failure.
    expect(message).not.toBe(sandboxErrorMessage({ reason: 'SOMETHING_ELSE' }));
    expect(alert.textContent).toContain(message);
    expect(exit()!.disabled).toBe(false);
    await act(async () => exit()!.click());
    expect(commands.map((command) => command.type)).toEqual(['next', 'next']);
  },
);

function fourStageStudy(index: number, extra: Partial<LearningView> = {}) {
  const view = study(extra);
  view.state.journey = 'four-stage';
  view.state.position.stageIndex = index;
  view.state.collected.first.openedStages = [index];
  view.milestones![0].stages = [
    'learnAndDecide',
    'planImplementation',
    'implementAndTest',
    'recapAndQuiz',
  ];
  return view;
}

function discussionToPlanner() {
  const first = fourStageStudy(0, {
    explainBoard: { whiteboard: null, lastSeq: null },
    role: 'discussion',
    actions: ['next'],
  });
  const planner: LearningView = {
    ...first,
    revision: 2,
    state: { ...first.state, position: { ...first.state.position, stageIndex: 1 } },
    stage: {
      kind: 'produce',
      agent: 'planner',
      writes: 'plan',
      reads: ['decisions'],
      reviewRequired: true,
      studentActions: ['chat', 'next'],
    },
    role: 'planner',
    actions: [],
    needsOpening: true,
    roleRun: null,
  };
  const queued: LearningView = {
    ...planner,
    revision: 3,
    busy: true,
    needsOpening: false,
    roleRun: { status: 'queued', failure: null, canRetry: false },
  };
  return { first, planner, queued };
}

it('keeps compact advancement in place and recovers a refused opening in all three layouts', async () => {
  mocks.renderCompanion = true;
  const { first, planner, queued } = discussionToPlanner();
  await mount(first);
  const received: { type: string; id: string }[] = [];
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(planner);
    const { command } = JSON.parse(String(init.body));
    received.push(command);
    if (command.type === 'next') return Response.json({ view: planner });
    if (received.length === 2)
      return Response.json(
        { error: { reason: 'STUDY_BUSY', code: 'SANDBOX_CONFLICT' } },
        { status: 409 },
      );
    return Response.json({ view: queued });
  });
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  await act(async () => button('pbl-companion-continue')!.click());
  expect(button('pbl-companion-avatar')?.getAttribute('aria-expanded')).toBe('false');
  expect(button('pbl-companion-recovery')?.textContent).toBe('pblV3.retryOpening');
  expect(
    container.querySelector('.pbl-compact-indicator [role="status"]')?.textContent ??
      container.textContent,
  ).toContain('pblV3.compactActivity.openingFailed');
  for (const toggle of ['pbl-companion-avatar', 'pbl-assistant-dock']) {
    await act(async () => button(toggle)!.click());
    const notice = container.querySelector('.pbl-recovery-notice')!;
    expect(notice.textContent).toContain(sandboxErrorMessage({ reason: 'STUDY_BUSY' }));
    expect(notice.querySelector('button')?.disabled).toBe(false);
  }
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.pbl-recovery-notice button')!.click(),
  );
  expect(received.map((c) => c.type)).toEqual(['next', 'begin', 'begin']);
  expect(received[2]).toEqual(received[1]);
  expect(container.querySelector('.pbl-recovery-notice')).toBeNull();
});

it.each(['next', 'begin'])(
  'withdraws the retry when the %s acknowledgement is lost but the planner is already queued',
  async (lost) => {
    mocks.renderCompanion = true;
    const { first, planner, queued } = discussionToPlanner();
    await mount(first);
    const received: string[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      if (!init?.body) return Response.json(queued);
      const { command } = JSON.parse(String(init.body));
      received.push(command.type);
      if (command.type === lost) throw new TypeError('Connection lost after commit');
      return Response.json({ view: planner });
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-continue"]')!.click(),
    );
    expect(received).toEqual(lost === 'next' ? ['next'] : ['next', 'begin']);
    expect(container.querySelector('[data-status-action="command"]')).toBeNull();
    expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="pbl-companion-avatar"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
  },
);

it('retries an unstarted planner opening from the toolbar with the refreshed revision', async () => {
  mocks.renderCompanion = true;
  const { first, planner, queued } = discussionToPlanner();
  await mount(first);
  const refreshed = { ...planner, revision: planner.revision + 1 };
  const attempts: { id: string; revision: number }[] = [];
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(refreshed);
    const { command } = JSON.parse(String(init.body));
    if (command.type === 'next') return Response.json({ view: planner });
    expect(command.type).toBe('begin');
    attempts.push(command);
    if (attempts.length === 1)
      return Response.json(
        { error: { code: 'SANDBOX_CONFLICT', reason: 'STUDY_BUSY' } },
        { status: 409 },
      );
    return Response.json({ view: { ...queued, revision: refreshed.revision + 1 } });
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-continue"]')!.click(),
  );
  const retry = container.querySelector<HTMLButtonElement>('[data-status-action="command"]')!;
  expect(retry.textContent).toContain('pblV3.retryOpening');
  expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).not.toBeNull();
  await act(async () => retry.click());
  expect(attempts.map((command) => command.revision)).toEqual([
    planner.revision,
    refreshed.revision,
  ]);
  expect(attempts[1]!.id).not.toBe(attempts[0]!.id);
  expect(container.querySelector('[data-status-action="command"]')).toBeNull();
  expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).toBeNull();
});

it('offers one local narration retry in the avatar, window and dock without interrupting the learner', async () => {
  mocks.renderCompanion = true;
  mocks.narrationPlaying = true;
  const view = fourStageStudy(1, {
    role: 'planner',
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const controls = () =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="pbl-narration-retry"]'),
    );
  const click = (id: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
  const field = container.querySelector<HTMLTextAreaElement>(
    '[data-testid="pbl-avatar-composer"] textarea',
  )!;
  await act(async () => field.focus());
  expect(controls()).toHaveLength(0);
  expect(
    container.querySelector('.pbl-compact-status [aria-label="pblV3.assistant.pause"]'),
  ).toBeNull();
  mocks.narrationFailed = true;
  await publish({ ...view, revision: 2 });
  expect(document.activeElement).toBe(field);
  for (const layout of ['avatar', 'window', 'dock']) {
    if (layout === 'window') await click('pbl-companion-avatar');
    if (layout === 'dock') await click('pbl-assistant-dock');
    expect(controls()).toHaveLength(1);
    const [retry] = controls();
    expect(retry.textContent).toContain('pblV3.assistant.retryNarration');
    expect(retry.closest('[hidden], [inert], button button')).toBeNull();
    expect(retry.closest('.pbl-compact-status') !== null).toBe(layout === 'avatar');
    expect(container.querySelector('[aria-label="pblV3.assistant.resume"]')).toBeNull();
    expect(container.querySelector('[aria-label="pblV3.assistant.pause"]')).toBeNull();
    await act(async () => {
      retry.focus();
      expect(document.activeElement).toBe(retry);
      retry.click();
    });
    const announcement = Array.from(container.querySelectorAll('[role="status"]')).filter((node) =>
      node.textContent?.includes('pblV3.assistant.narrationFailed'),
    );
    expect(announcement).toHaveLength(1);
  }
  expect(mocks.retryNarration).toHaveBeenCalledTimes(3);
  expect(mocks.pauseNarration).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  mocks.narrationFailed = false;
  await publish({ ...view, revision: 3 });
  expect(controls()).toHaveLength(0);
  expect(container.querySelector('[aria-label="pblV3.assistant.pause"]')).toBeNull();
});

it('lets the learner reopen the board after a code handoff and keeps it for an unavailable preview', async () => {
  mocks.renderCompanion = true;
  await mount(
    fourStageStudy(2, {
      files: ['src/app.ts'],
      application: { title: 'Preview', description: 'Running application' },
      explainBoard: { whiteboard: null, lastSeq: null },
    }),
  );
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="pbl-board-toggle"]')!;
  const expectBoard = (visible: boolean) => {
    expect(toggle.getAttribute('aria-pressed')).toBe(String(visible));
    expect(!!container.querySelector('[data-testid="pbl-explain-board"]')).toBe(visible);
  };
  expectBoard(false);
  await act(async () => mocks.board(true));
  expectBoard(true);

  const target = { path: 'src/app.ts', line: 1, pointer: 'laser' } as const;
  await act(async () => mocks.point(target, 'reply/first'));
  expectBoard(true);
  expect(mocks.canPointAt(target, 'reply/first')).toBe(false);
  const firstLine = mocks.showCodeLine;
  await act(async () => mocks.point(target, 'reply/second'));
  await act(async () => firstLine(true));
  expect(mocks.canPointAt(target, 'reply/second')).toBe(false);
  await act(async () => mocks.showCodeLine(true));
  expect(mocks.canPointAt(target, 'reply/second')).toBe(true);
  await act(async () => mocks.showCodeLine(false));
  expect(mocks.canPointAt(target, 'reply/second')).toBe(false);
  await act(async () => mocks.showCodeLine(true));
  await act(async () => mocks.board(false));
  expectBoard(false);
  await act(async () => toggle.click());
  expectBoard(true);
  const previewTarget = { selector: '#example', pointer: 'spotlight' } as const;
  await act(async () => mocks.point(previewTarget, 'reply/preview'));
  expect(mocks.canPointAt(previewTarget, 'reply/preview')).toBe(false);
  expectBoard(true);

  // Once the learner switches it off, new writing waits for them to reopen it.
  await act(async () => toggle.click());
  await act(async () => mocks.board(true));
  expectBoard(false);
  await act(async () => toggle.click());
  expectBoard(true);

  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="whiteboard-minimize"]')!.click(),
  );
  expectBoard(false);
  await act(async () => mocks.board(true));
  expectBoard(true);
});

it('reports a preview target only when the open frame locates the current cue', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    environmentId: 'environment',
    application: { title: 'Preview', description: 'Running application' },
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const target = { selector: '#demo', pointer: 'spotlight' } as const;
  await act(async () => mocks.board(true));
  await act(async () => mocks.point(target, 'reply/initial'));
  expect(container.querySelector('[data-testid="pbl-explain-board"]')).toBeTruthy();
  const frame = await showRunningPreview(view);
  const posts = vi.spyOn(frame.contentWindow!, 'postMessage');
  const currentRequest = () =>
    posts.mock.calls
      .map(([data]) => data)
      .filter((data) => data.type === 'openmaic-preview-measure')
      .at(-1)!.requestId as number;
  await act(async () => mocks.point(target, 'reply/first'));
  const first = currentRequest();
  const visibleRect = { x: 20, y: 20, width: 80, height: 30 };
  expect(mocks.canPointAt(target, 'reply/first')).toBe(false);
  await sendPreviewRect(frame, first, null);
  expect(container.querySelector('[data-testid="pbl-explain-board"]')).toBeTruthy();
  await act(async () => mocks.point(target, 'reply/second'));
  await sendPreviewRect(frame, first, visibleRect);
  expect(mocks.canPointAt(target, 'reply/second')).toBe(false);
  await sendPreviewRect(frame, currentRequest(), { ...visibleRect, y: 321 });
  expect(container.querySelector('[data-testid="pbl-explain-board"]')).toBeTruthy();
  const cover = document.createElement('aside');
  vi.mocked(document.elementsFromPoint).mockReturnValueOnce([cover, frame]);
  await sendPreviewRect(frame, currentRequest(), visibleRect);
  expect(mocks.canPointAt(target, 'reply/second')).toBe(false);
  const boardWindow = document.createElement('div');
  boardWindow.className = 'pbl-explain-board';
  vi.mocked(document.elementsFromPoint).mockReturnValueOnce([boardWindow, frame]);
  await sendPreviewRect(frame, currentRequest(), visibleRect);
  expect(mocks.canPointAt(target, 'reply/second')).toBe(true);
  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-application-open"]',
  )!;
  await act(async () => toggle.click());
  await act(async () => mocks.board(true));
  await act(async () => mocks.point(target, 'reply/reopened'));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('[data-testid="pbl-explain-board"]')).toBeTruthy();
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelector('[data-testid="pbl-explain-board"]')).toBeTruthy();
  await sendPreviewRect(frame, currentRequest(), visibleRect);
  expect(mocks.canPointAt(target, 'reply/reopened')).toBe(true);
  expect(container.querySelector('iframe')).toBe(frame);
});

it.each([false, true])(
  'keeps a healthy document interactive during a read-only transition (standalone=%s)',
  async (standalone) => {
    const view = fourStageStudy(2, {
      environmentId: 'environment',
      testedVersion: 'current',
      application: {
        title: 'Preview',
        description: 'Running application',
        ...(standalone ? { standaloneFrontend: true } : {}),
      },
    });
    let finish!: () => void;
    await mount(view, undefined, new Promise<void>((resolve) => (finish = resolve)));
    const frame = await showRunningPreview(view);
    await act(async () => exit()!.click());
    expect(commands.map(({ type }) => type)).toEqual(['next']);
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () => finish());
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
  },
);

it('returns from a report to the same application document', async () => {
  const view = study({
    environmentId: 'environment',
    reportAvailable: true,
    application: { title: 'Preview', description: 'Running application' },
  });
  view.state.status = 'completed';
  await mount(view);
  const frame = await showRunningPreview(view);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-pbl-tour="report"]')!.click(),
  );
  expect(frame.hasAttribute('inert')).toBe(true);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="pblV3.reportCopy.viewWorkbench"]')!
      .click(),
  );
  expect(container.querySelector('iframe')).toBe(frame);
  expect(frame.hasAttribute('inert')).toBe(false);
  expect(commands).toEqual([]);
});

it('keeps the whiteboard unavailable until the first opening begins', async () => {
  const view = fourStageStudy(0, {
    needsOpening: true,
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="pbl-board-toggle"]')!;
  expect(toggle.disabled).toBe(true);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  await publish({ ...view, revision: 2, needsOpening: false });
  expect(toggle.disabled).toBe(false);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
});

it.each(['avatar', 'window', 'docked', 'without board'] as const)(
  'offers guided learning as a normal first follow-up in the %s layout',
  async (layout) => {
    mocks.renderCompanion = layout !== 'without board';
    mocks.renderTranscript = true;
    const delivered = fourStageStudy(0, {
      suggestionTurn: { kind: 'guided-start', inputId: 9 },
      roleRun: { status: 'succeeded', failure: null, canRetry: false },
      stage: {
        kind: 'dialogue',
        agent: 'discussion',
        collects: 'decisions',
        reads: [],
        studentActions: ['chat', 'decide', 'next'],
      },
      role: 'discussion',
      actions: ['chat', 'decide'],
      decisions: [choice],
      explainBoard: mocks.renderCompanion ? { whiteboard: null, lastSeq: null } : undefined,
      conversation: [
        { id: 'previous-milestone', speaker: 'user', inputId: 1, parts: [] },
        {
          id: 'resumed-opening',
          speaker: 'discussion',
          inputId: 9,
          currentStage: true,
          status: 'succeeded',
          parts: [{ kind: 'text', id: 'opening', text: 'Here is your project.' }],
        },
      ],
    });
    const paused = structuredClone(delivered);
    paused.state.collected.first.openedStages = [];
    paused.canResumeOpening = true;
    delete paused.suggestionTurn;
    const guide = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-reply-suggestions"] button');
    let accepted!: () => void;
    await mount(paused, undefined, new Promise<void>((resolve) => (accepted = resolve)), 'chat');
    if (layout === 'window' || layout === 'docked') {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
      );
      if (layout === 'docked')
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[data-testid="pbl-assistant-dock"]')!.click(),
        );
    }
    expect(guide()).toBeNull();
    await publish({ ...delivered, revision: 2 });
    if (layout === 'avatar') {
      expect(guide()).not.toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-task"]')!.click(),
      );
      expect(
        container
          .querySelector('[data-testid="pbl-companion-avatar"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true');
      expect(
        container.querySelector('[data-pbl-tour="task-trigger"]')?.getAttribute('aria-expanded'),
      ).toBe('true');
    } else {
      expect(container.querySelector('[data-testid="pbl-decision-response"]')).toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!.click(),
      );
    }
    const choiceButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-decision-response"] button',
    )!;
    await act(async () => choiceButton.click());
    const draft = 'I have a different question.';
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pbl-learner-composer"] textarea',
    )!;
    const setDraft = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    expect(guide()!.closest('[data-turn-id]')?.getAttribute('data-turn-id')).toBe(
      'resumed-opening',
    );
    expect(guide()!.closest('[role="log"]')).toBeTruthy();
    expect(guide()!.textContent).toBe('pblV3.guideFromBeginning');
    await act(async () => input.focus());
    await setDraft(draft);
    expect(guide()).not.toBeNull();
    expect(document.activeElement).toBe(input);
    const reply = guide()!;
    await act(async () => {
      reply.click();
      reply.click();
    });
    expect(commands).toMatchObject([{ type: 'chat', text: 'pblV3.guideFromBeginning' }]);
    expect(guide()).toBeNull();
    expect(input.value).toBe(draft);
    await act(async () => accepted());
    await publish({
      ...delivered,
      revision: 3,
      conversation: [
        { id: 'follow-up', speaker: 'user', inputId: 12, currentStage: true, parts: [] },
        { id: 'reply', speaker: 'discussion', inputId: 12, currentStage: true, parts: [] },
      ],
    });
    expect(guide()).toBeNull();
    expect(input.value).toBe(draft);
    expect(choiceButton.getAttribute('aria-pressed')).toBe('true');
  },
);

function recapWithSuggestions() {
  return fourStageStudy(3, {
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      studentActions: ['chat', 'quiz'],
    },
    role: 'mentor',
    actions: ['chat', 'quiz'],
    questions: [{ q: 'What did you choose?', options: ['Amber', 'Blue'] }],
    roleRun: { status: 'succeeded', failure: null, canRetry: false },
    suggestionTurn: { kind: 'follow-up', inputId: 5 },
    conversation: [
      {
        id: 'question',
        currentStage: true,
        inputId: 5,
        speaker: 'user',
        parts: [{ kind: 'text', text: 'Can we discuss this?', id: 'question-text' }],
      },
      {
        id: 'recap-answer',
        currentStage: true,
        inputId: 5,
        speaker: 'mentor',
        status: 'succeeded',
        parts: [
          { kind: 'text', id: 'explain', text: 'What should we discuss?' },
          {
            kind: 'tool',
            id: 'cue',
            name: 'cue_user',
            action: 'tool',
            status: 'succeeded',
            args: { options: ['Give me a hint', 'Compare two examples'] },
          },
        ],
      },
    ],
  });
}
it('keeps a declined suggestion as an editable chat draft without submitting a quiz', async () => {
  mocks.renderTranscript = true;
  await mount(recapWithSuggestions(), 'PROGRESS_CHANGED', undefined, 'chat');
  const reply = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-reply-suggestions"] button',
  )!;
  expect(reply.textContent).toBe('Give me a hint');
  await act(async () => reply.click());
  expect(commands).toMatchObject([{ type: 'chat', text: 'Give me a hint' }]);
  expect(container.querySelector('textarea')!.value).toBe('Give me a hint');
});

it('keeps the recap suggestions out of the conversation while a quiz answer is in progress', async () => {
  mocks.renderTranscript = true;
  await mount(recapWithSuggestions());
  expect(container.querySelector('[data-testid="pbl-reply-suggestions"]')).not.toBeNull();
  const drawer = await openTaskDrawer();
  await act(async () => drawer.querySelector<HTMLInputElement>('input[type=radio]')!.click());
  await act(async () =>
    drawer.querySelector<HTMLButtonElement>('[aria-label="pblV3.journey.closeDetails"]')!.click(),
  );
  expect(container.querySelector('.pbl-task-drawer')).toBeNull();
  expect(container.querySelector('[data-testid="pbl-reply-suggestions"]')).toBeNull();
  expect(commands).toEqual([]);
});

it('shares the avatar draft with the pane and submits it in place, including during IME composition', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(1, {
    role: 'planner',
    actions: ['chat', 'next'],
    planApprovalHash: 'a'.repeat(64),
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const compact = () =>
    container.querySelector<HTMLElement>('[data-testid="pbl-avatar-composer"]')!;
  const field = () => compact().querySelector('textarea')!;
  const click = (id: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
  expect(compact().dataset.expanded).toBe('false');
  const advance = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-companion-continue"]',
  )!;
  expect(advance.closest('.pbl-avatar-footer')).toBe(compact().closest('.pbl-avatar-footer'));
  expect(advance.closest('form')).toBeNull();
  await act(async () => field().focus());
  expect(compact().dataset.expanded).toBe('true');
  const draft = 'Why save this draft?';
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field(),
      draft,
    );
    field().dispatchEvent(new Event('input', { bubbles: true }));
    field().blur();
  });
  expect(compact().dataset.expanded).toBe('true');
  expect(container.querySelector('[data-testid="pbl-companion-continue"]')).toBeTruthy();
  await click('pbl-companion-avatar');
  expect(
    container.querySelector<HTMLTextAreaElement>('[data-testid="pbl-learner-composer"] textarea')
      ?.value,
  ).toBe(draft);
  await click('pbl-assistant-close');
  expect(field().value).toBe(draft);
  await act(async () => {
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
    );
  });
  expect(commands).toHaveLength(0);
  await act(async () => {
    field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(commands).toMatchObject([{ type: 'chat', text: draft }]);
  expect(field().value).toBe('');
  expect(compact().dataset.expanded).toBe('false');
  expect(
    container.querySelector('[data-testid="pbl-companion-avatar"]')?.getAttribute('aria-expanded'),
  ).toBe('false');
  expect(container.querySelector('[data-testid="pbl-companion-speech"]')).toBeNull();
  // With an unsent draft, the adjacent next action must never submit the form.
  await act(async () => {
    field().focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field(),
      'Unsent question',
    );
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('pbl-companion-continue');
  expect(commands).toMatchObject([
    { type: 'chat', text: draft },
    { type: 'next', expectedHash: view.planApprovalHash },
  ]);
  expect(
    container.querySelector('[data-testid="pbl-companion-avatar"]')?.getAttribute('aria-expanded'),
  ).toBe('false');
});

it('continues the latest stopped question even with an earlier paused opening, or sends a new draft', async () => {
  mocks.renderCompanion = true;
  const turn = { sessionId: 'discussion', inputSeq: 7 };
  const view = fourStageStudy(0, {
    role: 'discussion',
    actions: ['chat'],
    canResumeOpening: true,
    roleRun: {
      status: 'cancelled',
      failure: null,
      canRetry: true,
      pausedByLearner: true,
      pausedTurn: turn,
    },
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  const avatar = container.querySelector<HTMLElement>('[data-testid="pbl-avatar-composer"]')!;
  expect(container.querySelector('[data-testid="pbl-companion-recovery"]')).toBeNull();
  await act(async () => avatar.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click());
  expect(commands[0]).toMatchObject({ type: 'retry', expectedTurn: turn });
  expect(commands[0]).not.toHaveProperty('resumeOpening');
  const field = avatar.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field,
      'Can we use another example?',
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(avatar.querySelector('[data-resume-reply]')).toBeNull();
  await act(async () =>
    avatar.querySelector<HTMLButtonElement>('[aria-label="pblV3.send"]')!.click(),
  );
  expect(commands[1]).toMatchObject({ type: 'chat', text: 'Can we use another example?' });
  expect(commands[1]).not.toHaveProperty('expectedTurn');
});

it('continues the stopped learner question without retrying an earlier repair', async () => {
  mocks.renderCompanion = true;
  const turn = { sessionId: 'coder', inputSeq: 31 };
  const view = fourStageStudy(2, {
    actions: ['chat', 'evaluate'],
    repairAction: { type: 'retry', evaluationId: 'earlier-test' },
    roleRun: {
      status: 'cancelled',
      failure: null,
      canRetry: true,
      pausedByLearner: true,
      pausedTurn: turn,
    },
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  await mount(view);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-resume-reply]')!.click());
  expect(commands).toMatchObject([{ type: 'retry', expectedTurn: turn }]);
  expect(commands[0]).not.toHaveProperty('evaluationId');
  const repair = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-companion-recovery"]',
  )!;
  expect(repair.textContent).toBe('pblV3.testResult.retryRepair');
  await act(async () => repair.click());
  expect(commands[1]).toMatchObject({ type: 'retry', evaluationId: 'earlier-test' });
  expect(commands[1]).not.toHaveProperty('expectedTurn');
});

it('reveals the shared question field on pointer rest while leaving a crossed stage action in place', async () => {
  mocks.renderCompanion = true;
  await mount(
    fourStageStudy(1, {
      role: 'planner',
      actions: ['chat', 'next'],
      planApprovalHash: 'a'.repeat(64),
      explainBoard: { whiteboard: null, lastSeq: null },
    }),
  );
  const field = container.querySelector<HTMLElement>('[data-testid="pbl-avatar-composer"]')!;
  const ask = field.querySelector('textarea')!;
  const next = container.querySelector<HTMLElement>('[data-testid="pbl-companion-continue"]')!;
  const point = (kind: string, target: HTMLElement, related?: HTMLElement) =>
    target.dispatchEvent(new MouseEvent(kind, { bubbles: true, relatedTarget: related }));
  vi.useFakeTimers();
  try {
    await act(async () => {
      point('pointerover', ask);
      vi.advanceTimersByTime(60);
      point('pointerout', ask, next);
      vi.advanceTimersByTime(240);
    });
    expect(field.dataset.expanded).toBe('false');
    await act(async () => {
      point('pointerover', ask);
      vi.advanceTimersByTime(220);
    });
    expect(field.dataset.expanded).toBe('true');
    expect(next.isConnected).toBe(true);
    await act(async () => {
      point('pointerout', ask, next);
    });
    expect(field.dataset.expanded).toBe('false');
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the plan exit visible while a question is being answered, then accepts the displayed plan without waiting for narration', async () => {
  const hash = 'a'.repeat(64);
  const view = fourStageStudy(1, {
    stage: {
      kind: 'produce',
      agent: 'planner',
      writes: 'plan',
      reads: [],
      studentActions: ['chat', 'next'],
      reviewRequired: true,
    },
    role: 'planner',
    planApprovalHash: hash,
    conversation: [
      {
        id: 'follow-up',
        speaker: 'planner',
        currentStage: true,
        status: 'succeeded',
        parts: [{ kind: 'text', id: 'answer', text: 'Both designs use a list.' }],
      },
    ],
    explainBoard: { whiteboard: null, lastSeq: null },
  });
  let acknowledgeChat = () => {};
  await mount(
    view,
    undefined,
    new Promise<void>((resolve) => {
      acknowledgeChat = resolve;
    }),
    'chat',
  );
  await act(async () => mocks.told({ id: 'follow-up', part: 0, said: 0.1 }));
  expect(exit()?.disabled).toBe(false);
  const input = container.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'How will this work?',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="pblV3.send"]')!.click(),
  );
  expect(exit()?.disabled).toBe(true);
  expect(exit()?.textContent).toContain('pblV3.waitForReply');
  await publish({ ...view, revision: 2, busy: true });
  await act(async () => acknowledgeChat());
  expect(exit()?.disabled).toBe(true);
  expect(bar()?.getAttribute('data-attention')).toBe('false');
  await act(async () => exit()!.click());
  expect(commands.map(({ type }) => type)).toEqual(['chat']);
  await publish({ ...view, revision: 3, busy: false });
  expect(exit()?.disabled).toBe(false);
  expect(exit()?.textContent).not.toContain('pblV3.waitForReply');
  expect(bar()?.getAttribute('data-ready')).toBe('true');
  await act(async () => exit()!.click());
  expect(commands.at(-1)).toMatchObject({ type: 'next', expectedHash: hash });
});

const choice = {
  id: 'light',
  prompt: 'Which light?',
  options: [
    { id: 'a', label: 'Amber' },
    { id: 'b', label: 'Blue' },
  ],
};

it('holds the toolbar retry for a failed exit while a new reply is active', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'evaluate', 'next'] });
  await mount(view, 'PBL_EXIT_BUILD_REQUIRED');
  await act(async () => exit()!.click());
  await publish({ ...view, busy: true });
  const retry = container.querySelector<HTMLButtonElement>('[data-status-action="command"]')!;
  expect(retry.disabled).toBe(true);
  expect(retry.title).toContain('pblV3.waitForReply');
  await act(async () => retry.click());
  expect(commands).toHaveLength(1);
  await publish({ ...view, busy: false });
  expect(retry.disabled).toBe(false);
  await act(async () => retry.click());
  expect(commands[1]).toEqual(commands[0]);
});

it('reveals the exit after the opening and keeps it visible during later questions in every layout', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    role: 'discussion',
    decisions: [choice],
    actions: ['chat', 'decide', 'next'],
    explainBoard: { whiteboard: null, lastSeq: null },
    busy: true,
    canSubmitDecisionDuringReply: true,
  });
  view.state.collected.first.decisions = [{ id: 'light', chosen: 'a', revision: 1 }];
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  const assertWaiting = (action: HTMLButtonElement | null) => {
    expect(action?.disabled).toBe(true);
    expect(action?.textContent).toContain('pblV3.waitForReply');
    expect(document.getElementById(action!.getAttribute('aria-describedby')!)?.textContent).toBe(
      'pblV3.waitForReply',
    );
    action!.click();
  };
  const opening = structuredClone(view);
  opening.actions = ['decide'];
  opening.state.collected.first.openedStages = [];
  await mount(opening);
  expect(button('pbl-companion-continue')).toBeNull();
  await publish({
    ...opening,
    revision: 2,
    actions: ['chat', 'decide'],
    busy: false,
    canResumeOpening: true,
    roleRun: { status: 'cancelled', failure: null, canRetry: true },
  });
  expect(button('pbl-companion-continue')).toBeNull();
  expect(button('pbl-companion-recovery')?.textContent).toContain('pblV3.resumeOpening');
  await act(async () => button('pbl-companion-recovery')!.click());
  expect(commands).toMatchObject([{ type: 'begin', resumeOpening: true }]);
  expect(button('pbl-companion-avatar')?.getAttribute('aria-expanded')).toBe('false');
  await publish({ ...view, busy: false, revision: 3 });
  expect(button('pbl-companion-continue')?.disabled).toBe(false);
  await publish({ ...view, revision: 4 });
  assertWaiting(button('pbl-companion-continue'));
  await act(async () => button('pbl-companion-avatar')!.click());
  assertWaiting(exit());
  await act(async () => button('pbl-assistant-dock')!.click());
  assertWaiting(exit());
  expect(commands).toHaveLength(1);
  await publish({
    ...view,
    revision: 5,
    busy: false,
    roleRun: { status: 'cancelled', canRetry: true, failure: null },
  });
  expect(exit()?.disabled).toBe(false);
  expect(container.querySelector('[data-testid="pbl-decision-response"]')).toBeNull();
  await act(async () => exit()!.click());
  expect(commands).toMatchObject([{ type: 'begin' }, { type: 'next' }]);
});

it.each(['idle', 'opening', 'follow-up'] as const)(
  'submits the selected decision independently of the current teaching turn (%s)',
  async (turn) => {
    const replying = turn !== 'idle';
    const view = fourStageStudy(0, {
      stage: {
        kind: 'dialogue',
        agent: 'discussion',
        collects: 'decisions',
        reads: [],
        studentActions: ['chat', 'decide', 'next'],
      },
      role: 'discussion',
      actions: ['chat', 'decide'],
      busy: replying,
      canSubmitDecisionDuringReply: replying,
      decisions: [choice],
    });
    if (turn === 'opening') view.state.collected.first.openedStages = [];
    await mount(view);
    const disclosure = container.querySelector<HTMLButtonElement>(
      '[data-pbl-tour="task-trigger"]',
    )!;
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="pbl-decision-response"]')).toBeNull();
    await act(async () => disclosure.click());
    const form = () =>
      container.querySelector('.pbl-task-drawer [data-testid="pbl-decision-response"]')!;
    const submit = () =>
      [...form().querySelectorAll('button')].find((b) => b.textContent === 'pblV3.submitDecision')!;
    expect(submit().disabled).toBe(true);
    expect(container.querySelector('textarea')).not.toBeNull();
    await act(async () => form().querySelector('button')!.click());
    await act(async () => disclosure.click());
    await publish({ ...view, revision: view.revision + 1 });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    await act(async () => disclosure.click());
    expect(form().querySelector('button[aria-pressed="true"]')).not.toBeNull();
    expect(commands).toEqual([]);
    expect(submit().disabled).toBe(false);
    expect(exit()).toBeNull();
    await act(async () => submit().click());
    expect(commands).toEqual([
      expect.objectContaining({ type: 'decide', decisionId: 'light', chosen: 'a' }),
    ]);
    view.state.collected.first.decisions = [{ id: 'light', chosen: 'a', revision: 2 }];
    await publish({ ...view, revision: 2, actions: ['chat', 'decide', 'next'] });
    expect(exit()?.disabled).toBe(replying);
    if (replying) {
      expect(exit()?.textContent).toContain('pblV3.waitForReply');
      await publish({ ...view, revision: 3, busy: false, actions: ['chat', 'decide', 'next'] });
    }
    expect(exit()?.disabled).toBe(false);
  },
);

it.each([
  'delivered',
  'decision updated elsewhere',
  'different study',
  'second conflict',
  'receipt lost',
] as const)('only retries the submitted decision across opening delivery (%s)', async (outcome) => {
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    actions: ['chat', 'decide', 'next'],
    role: 'discussion',
    busy: true,
    canSubmitDecisionDuringReply: true,
    decisions: [choice],
  });
  const original = view.state.collected.first;
  original.openedStages = [];
  original.decisions = [{ id: 'light', chosen: 'a', revision: 0 }];
  await mount(view);
  const after = structuredClone(view);
  after.revision++;
  after.busy = false;
  after.state.collected.first.openedStages = [0];
  if (outcome === 'decision updated elsewhere') after.state.collected.first.decisions[0].revision++;
  if (outcome === 'different study') after.id = 'different-study';
  const received: Array<{ id: string; type: string; chosen: string; revision: number }> = [];
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return new Response(JSON.stringify(after));
    received.push(JSON.parse(String(init.body)).command);
    if (received.length === 1 || outcome === 'second conflict') {
      return new Response(
        JSON.stringify({ error: { code: 'SANDBOX_CONFLICT', reason: 'PROGRESS_CHANGED' } }),
        { status: 409 },
      );
    }
    if (received.length === 2 && outcome === 'receipt lost')
      throw new TypeError('Connection closed');
    return new Response(JSON.stringify({ view: after }));
  });
  const toggle = container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!;
  await act(async () => toggle.click());
  const form = container.querySelector('[data-testid="pbl-decision-response"]')!;
  await act(async () =>
    form.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')[1].click(),
  );
  await act(async () =>
    [...form.querySelectorAll('button')].find((b) => b.textContent === 'pblV3.resubmit')!.click(),
  );
  if (outcome === 'decision updated elsewhere' || outcome === 'different study') {
    expect(received).toHaveLength(1);
    return;
  }
  expect(received).toHaveLength(2);
  expect(received[0]).toMatchObject({ type: 'decide', chosen: 'b', revision: view.revision });
  expect(received[1]).toEqual({ ...received[0], revision: after.revision });
  if (outcome === 'receipt lost') {
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'pblV3.statusDetails.retrySubmission')!
        .click(),
    );
    expect(received[2]).toEqual(received[1]);
  }
});

it('summarizes pending, partially submitted, and finished decisions on the closed task trigger', async () => {
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    role: 'discussion',
    decisions: [choice, { ...choice, id: 'order' }],
    actions: ['chat', 'decide'],
  });
  const status = () =>
    container.querySelector('[data-pbl-tour="task-trigger"] [data-testid="pbl-drawer-status"]');
  view.state.collected.first.openedStages = [];
  await mount(view);
  expect(status()).toBeNull();
  view.state.collected.first.openedStages = [0];
  await publish({ ...view, revision: 2 });
  expect(status()?.textContent).toBe('pblV3.journey.decisionForm');
  view.state.collected.first.decisions = [{ id: 'order', chosen: 'a', revision: 3 }];
  await publish({ ...view, revision: 3 });
  expect(status()?.textContent).toBe('pblV3.taskStatus.decisionProgress');
  view.state.collected.first.decisions.push({ id: 'light', chosen: 'b', revision: 4 });
  await publish({ ...view, revision: 4, actions: ['chat', 'decide', 'next'] });
  expect(status()?.textContent).toBe('pblV3.taskStatus.decisionsDone');
  expect(status()?.querySelector('svg.lucide-check')).toBeTruthy();
  expect(
    container.querySelector('[data-pbl-tour="task-trigger"]')?.getAttribute('aria-expanded'),
  ).toBe('false');
});

it('keeps an already submitted decision editable and blocks advancing past an unsubmitted change', async () => {
  const view = fourStageStudy(0, {
    stage: {
      kind: 'dialogue',
      agent: 'discussion',
      collects: 'decisions',
      reads: [],
      studentActions: ['chat', 'decide', 'next'],
    },
    role: 'discussion',
    actions: ['chat', 'decide', 'next'],
    decisions: [choice],
  });
  view.state.collected.first.decisions = [{ id: 'light', chosen: 'a', revision: 1 }];
  await mount(view);
  expect(exit()?.disabled).toBe(false);
  const toggle = container.querySelector<HTMLButtonElement>('[data-pbl-tour="task-trigger"]')!;
  await act(async () => toggle.click());
  const options = container.querySelectorAll<HTMLButtonElement>(
    '[data-testid="pbl-decision-response"] button[aria-pressed]',
  );
  await act(async () => options[1].click());
  expect(exit()?.disabled).toBe(true);
  expect(commands).toEqual([]);
  await act(async () => options[0].click());
  expect(exit()?.disabled).toBe(false);
});

it.each([false, true])(
  'holds testing and any earned recap exit while the coder replies (passed=%s)',
  async (passed) => {
    const view = fourStageStudy(2, {
      actions: passed ? ['chat', 'next'] : ['chat', 'evaluate'],
      ...(passed ? { testedVersion: 'current' as const } : {}),
    });
    await mount(view);
    expect(container.querySelector('[data-testid="pbl-test-details"]')).toBeNull();
    const drawer = await openTaskDrawer();
    const run = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!;
    expect(drawer.querySelector('[data-testid="pbl-test-details"]')).not.toBeNull();
    expect(drawer.querySelector('[data-testid="pbl-test-summary"]')).toBeNull();
    expect(run.disabled).toBe(passed);
    if (passed) expect(run.textContent).toContain('pblV3.testResult.sameVersion');
    await publish({ ...view, revision: 2, busy: true });
    expect(run.disabled).toBe(true);
    expect(container.textContent).toContain('pblV3.waitForReply');
    if (passed) expect(exit()?.disabled).toBe(true);
    else expect(exit()).toBeNull();
    await act(async () => {
      run.click();
      exit()?.click();
    });
    expect(commands).toEqual([]);
    await publish({ ...view, revision: 3, busy: false });
    if (passed) expect(exit()?.disabled).toBe(false);
    expect(run.disabled).toBe(passed);
    if (passed) {
      await publish({
        ...view,
        revision: 4,
        actions: ['chat', 'evaluate'],
        testedVersion: 'changed',
      });
      expect(run.disabled).toBe(false);
      expect(run.textContent).toContain('pblV3.testResult.retest');
      expect(exit()).toBeNull();
    }
    await act(async () => run.click());
    expect(commands).toEqual([expect.objectContaining({ type: 'evaluate' })]);
  },
);

it.each(['passed', 'failed'] as const)(
  'shows a recorded %s test during narration when the saved version cannot yet be checked',
  async (status) => {
    mocks.renderCompanion = true;
    mocks.narrationPlaying = true;
    const result = {
      id: 'one-run',
      status,
      publicDiagnostics: {
        caseResults: [
          { id: 'a', label: 'first check', passed: true },
          { id: 'b', label: 'second check', passed: status === 'passed', reason: 'output' },
        ],
      },
    } as NonNullable<LearningView['state']['collected'][string]['tests']>;
    const view = fourStageStudy(2, {
      actions: ['chat', 'edit'],
      testedVersion: 'unavailable',
      lastTestResult: result,
    });
    await mount(view);
    const drawer = await openTaskDrawer();
    const details = drawer.querySelector<HTMLElement>('[data-testid="pbl-test-details"]')!;
    expect(details.dataset.state).toBe(status);
    expect(details.textContent).toContain('pblV3.testResult.lastRun');
    expect(details.textContent).toContain(status === 'passed' ? '2/2 passed' : '1/2 passed');
    expect(details.textContent).toContain('second check');
    expect(details.textContent).toContain('pblV3.testResult.hints.versionUnavailable');
    expect(exit()).toBeNull();
    expect(drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!.disabled).toBe(
      true,
    );
    view.state.collected.first!.tests = result;
    await publish({ ...view, testedVersion: 'current', lastTestResult: undefined });
    expect(details.textContent).not.toContain('pblV3.testResult.lastRun');
    expect(details.textContent).toContain(status === 'passed' ? '2/2 passed' : '1/2 passed');
    expect(commands).toEqual([]);
  },
);

it('offers a same-source evidence retry without inviting a code edit or advancing', async () => {
  const view = fourStageStudy(2, {
    actions: ['chat', 'evaluate'],
    applicationEvidence: { caseId: 'first-evidence', hint: 'Wait for **both replies**.' },
  });
  await mount(view);
  const drawer = await openTaskDrawer();
  expect(drawer.textContent).toContain('pblV3.testResult.hints.evidenceRequired');
  view.testedVersion = 'current';
  view.repairAction = { type: 'repair', evaluationId: 'failed' };
  view.state.collected.first.tests = {
    id: 'failed',
    status: 'failed',
    publicDiagnostics: {
      caseResults: [
        { id: 'first-evidence', label: 'Reply quality', passed: false, reason: 'output' },
      ],
    },
  } as NonNullable<LearningView['state']['collected'][string]['tests']>;
  await publish({ ...view, revision: 2 });
  expect(drawer.textContent).toContain('pblV3.testResult.hints.evidenceRetry Reply quality');
  expect(drawer.textContent).toContain('Wait for both replies.');
  expect(drawer.textContent).toContain('pblV3.testResult.requestDiagnosis');
  expect(drawer.textContent).not.toContain('pblV3.testResult.sameVersion');
  expect(exit()).toBeNull();
  const run = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!;
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(commands).toEqual([expect.objectContaining({ type: 'evaluate' })]);
  vi.mocked(fetch).mockResolvedValueOnce(
    new Response(
      JSON.stringify({ view: { ...view, revision: 4 }, result: { evidence: 'missing' } }),
    ),
  );
  await publish({
    ...view,
    revision: 3,
    evaluation: { id: 'check', state: 'exited', stdout: '', stderr: '' },
  });
  const notice = () =>
    container.querySelector('[data-testid="pbl-workspace-status"]')?.textContent ?? '';
  expect(notice()).toContain('pblV3.testResult.hints.evidenceRetry Reply quality');
  await publish({ ...view, revision: 5, repairAction: { type: 'retry', evaluationId: 'failed' } });
  expect(drawer.textContent).toContain('pblV3.testResult.requestDiagnosis');
  expect(drawer.textContent).not.toContain('pblV3.testResult.hints.repairInterrupted');
  const passed = structuredClone(view);
  delete passed.repairAction;
  passed.state.collected.first.tests = {
    ...view.state.collected.first.tests,
    id: 'passed',
    status: 'passed',
  };
  await publish({ ...passed, revision: 6, actions: ['chat', 'next'] });
  expect(notice()).not.toContain('pblV3.testResult.hints.evidenceRetry');
});

it('keeps a file draft on the saved verdict until a different saved version is confirmed', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'edit', 'next'], testedVersion: 'current' });
  await mount(view);
  const drawer = await openTaskDrawer();
  const run = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')!;
  await act(async () => mocks.dirty(true));
  expect(run.disabled).toBe(true);
  expect(exit()?.disabled).toBe(true);
  expect(run.textContent).toContain('pblV3.testResult.saveFirst');
  await act(async () => run.click());
  await act(async () => mocks.dirty(false));
  expect(run.disabled).toBe(true);
  expect(exit()?.disabled).toBe(false);
  expect(run.textContent).toContain('pblV3.testResult.sameVersion');
  await publish({
    ...view,
    revision: 2,
    testedVersion: 'changed',
    actions: ['chat', 'edit', 'evaluate'],
  });
  expect(run.disabled).toBe(false);
  expect(exit()).toBeNull();
  expect(commands).toEqual([]);
});

it.each(['repair', 'retry'] as const)(
  'requests %s for the failed test without running it again',
  async (type) => {
    const evaluationId = 'failed';
    const view = fourStageStudy(2, {
      actions: ['edit', 'chat'],
      testedVersion: 'current',
      repairAction: { type, evaluationId },
    });
    view.state.collected.first.tests = {
      id: evaluationId,
      status: 'failed',
      evaluator: 'sandbox-command',
      milestoneId: 'first',
      stageIndex: 2,
      revision: { id: 'files', provider: 'sandbox', createdAt: '' },
      decisionRecordIds: [],
      startedAt: '',
      completedAt: '',
    };
    await mount(view);
    const drawer = await openTaskDrawer();
    const repair = drawer.querySelector<HTMLButtonElement>('[data-testid="pbl-test-repair"]')!;
    expect(repair.textContent).toContain(
      type === 'repair' ? 'pblV3.testResult.requestRepair' : 'pblV3.testResult.retryRepair',
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-run-tests"]')?.disabled,
    ).toBe(true);
    await act(async () => repair.click());
    expect(commands).toEqual([expect.objectContaining({ type, evaluationId })]);
  },
);

it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])(
  'allows quiz drafting during a reply and submission once the reply ends regardless of the preview (ready=%s, replying=%s)',
  async (ready, replying) => {
    const view = fourStageStudy(3, {
      stage: {
        kind: 'mentor_say',
        agent: 'mentor',
        skill: 'recap',
        say: 'Review',
        reads: [],
        studentActions: ['chat', 'quiz'],
      },
      role: 'mentor',
      actions: ['chat', 'quiz'],
      environment: ready ? { ready: true, state: 'running' } : null,
      busy: replying,
      questions: [{ q: 'What did you choose?', options: ['Amber', 'Blue'] }],
    });
    await mount(view);
    expect(exit()).toBeNull();
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.querySelector('input[type=radio]')).toBeNull();
    const drawer = await openTaskDrawer();
    const submit = [...drawer.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('pblV3.submitQuiz'),
    )!;
    expect(submit.disabled).toBe(true);
    await act(async () => container.querySelector<HTMLInputElement>('input[type=radio]')!.click());
    if (replying) {
      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toContain('pblV3.waitForReply');
      await act(async () => submit.click());
      expect(commands).toEqual([]);
      await publish({ ...view, revision: 2, busy: false });
    }
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(commands).toEqual([expect.objectContaining({ type: 'quiz', answers: [0] })]);
  },
);

it('shows the read-only repair hint only while the coder handles the failed test', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'edit', 'evaluate'], busy: true });
  view.state.collected.first.tests = {
    id: 'test-1',
    status: 'failed',
    evaluator: 'sandbox-command',
    milestoneId: 'first',
    stageIndex: 2,
    revision: { id: 'v1', provider: 'sandbox', createdAt: '2026-11-29' },
    decisionRecordIds: [],
    startedAt: '2026-11-29',
    completedAt: '2026-11-29',
  };
  await mount({ ...view, repairingTest: true });
  const drawer = await openTaskDrawer();
  const details = () => drawer.querySelector('[data-testid="pbl-test-details"]')?.textContent;
  expect(details()).toContain('pblV3.testResult.hints.repairing');
  const revised = structuredClone(view);
  revised.state.collected.first.tests = null;
  await publish({ ...revised, repairingTest: true, revision: 2 });
  expect(drawer.isConnected).toBe(true);
  expect(details()).toContain('pblV3.testResult.repairing');
  expect(details()).toContain('pblV3.testResult.hints.repairing');
  await publish({ ...revised, busy: false, revision: 3 });
  expect(
    container.querySelector('[data-testid="pbl-test-details"]')?.getAttribute('data-state'),
  ).toBe('idle');
  // An ordinary follow-up still locks the editor and has its own run status.
  await publish({ ...view, revision: 4 });
  expect(details()).toContain('pblV3.testResult.hints.failed');
  expect(details()).not.toContain('pblV3.testResult.hints.repairing');
});

it('shows the previous quiz feedback until an edited four-stage answer is resubmitted', async () => {
  const view = fourStageStudy(3, {
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      studentActions: ['chat', 'quiz'],
    },
    role: 'mentor',
    actions: ['chat', 'quiz'],
    questions: [
      {
        q: 'Which item comes first?',
        options: ['Old', 'New'],
        feedback: { passed: false, selectedAnswer: 0 },
      },
    ],
  });
  view.state.collected.first.quiz = {
    id: 'attempt',
    attempt: 1,
    passed: false,
    score: 0,
    total: 1,
    wrong: [0],
    answers: [0],
  };
  await mount(view);
  expect(container.querySelector('[data-testid="pbl-drawer-status"]')?.textContent).toBe(
    'pblV3.taskStatus.quizRevise',
  );
  const drawer = await openTaskDrawer();
  const form = drawer.querySelector<HTMLElement>('.pbl-task-scroll')!;
  const options = form.querySelectorAll<HTMLInputElement>('input[type=radio]');
  const submit = form.querySelector('button')!;
  expect(form.hidden).toBe(false);
  expect(options[0].checked).toBe(true);
  expect(submit.disabled).toBe(true);
  expect(submit.textContent).toContain('pblV3.submitted');
  await act(async () => options[1].click());
  expect(form.textContent).toContain('pblV3.quizChanged');
  expect(form.textContent).toContain('pblV3.quizIncorrect');
  expect(submit.disabled).toBe(false);
  expect(submit.textContent).toContain('pblV3.resubmit');
  await act(async () => options[0].click());
  expect(submit.disabled).toBe(true);
  expect(form.textContent).not.toContain('pblV3.quizChanged');
  expect(commands).toEqual([]);
  await act(async () => options[1].click());
  await act(async () => submit.click());
  expect(commands).toMatchObject([{ type: 'quiz', answers: [1] }]);
});

it('offers an adapted, completed recap quiz for review only inside the task drawer', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(3, {
    explainBoard: { whiteboard: null, lastSeq: null },
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      // Retained from the original seven-stage recap after adapting the study.
      studentActions: ['chat', 'next'],
    },
    role: 'mentor',
    actions: [],
    questions: [{ q: 'Which item comes first?', options: ['Old', 'New'] }],
  });
  view.state.status = 'completed';
  await mount(view);
  const face = container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!;
  expect(face.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('[data-testid="pbl-companion-task"]')).toBeNull();
  await act(async () => face.click());
  expect(container.querySelector('[data-testid="pbl-drawer-status"]')).toBeNull();
  view.state.collected.first.quiz = {
    id: 'completed-quiz',
    attempt: 1,
    passed: true,
    score: 1,
    total: 1,
    wrong: [],
    answers: [1],
  };
  await publish({ ...view, revision: 2 });
  expect(container.querySelector('[data-testid="pbl-drawer-status"]')?.textContent).toBe(
    'pblV3.taskStatus.quizDone',
  );
  const drawer = await openTaskDrawer();
  const choices = drawer.querySelectorAll<HTMLInputElement>('input[type=radio]');
  expect(choices).toHaveLength(2);
  expect([...choices].every((choice) => choice.disabled)).toBe(true);
  expect(commands).toEqual([]);
});

it('never presents an unsubmitted draft as a recorded choice in a read-only quiz', async () => {
  const view = fourStageStudy(3, {
    stage: {
      kind: 'mentor_say',
      agent: 'mentor',
      say: 'Review',
      reads: [],
      studentActions: ['chat', 'quiz'],
    },
    role: 'mentor',
    actions: ['chat', 'quiz'],
    questions: [{ q: 'Which item comes first?', options: ['Old', 'New'] }],
  });
  await mount(view);
  const drawer = await openTaskDrawer();
  const radios = () => [...drawer.querySelectorAll<HTMLInputElement>('input[type=radio]')];
  await act(async () => radios()[1].click());
  expect(radios()[1].checked).toBe(true);
  // The read-only view has questions but no retained grading receipt.
  await publish({
    ...view,
    revision: 2,
    actions: [],
    state: { ...view.state, status: 'completed' },
  });
  expect(radios().map((radio) => [radio.checked, radio.disabled])).toEqual([
    [false, true],
    [false, true],
  ]);
  expect(drawer.querySelector('.pbl-task-scroll button')).toBeNull();
  expect(commands).toEqual([]);
});

it.each(['opening', 'repair', 'environment', 'reconnecting', 'dirty'] as const)(
  'keeps %s as a barrier to advancing even with a delivered artifact',
  async (barrier) => {
    if (barrier === 'reconnecting') mocks.stream = 'retrying';
    await mount(
      fourStageStudy(2, {
        busy: ['opening', 'repair'].includes(barrier),
        environment: barrier === 'environment' ? null : { ready: true, state: 'running' },
      }),
    );
    if (barrier === 'dirty') await act(async () => mocks.dirty(true));
    expect(exit()?.disabled).toBe(true);
    await act(async () => exit()!.click());
    expect(commands.map(({ type }) => type)).toEqual(barrier === 'environment' ? ['prepare'] : []);
  },
);

it('offers both a question and an explicit continuation of the interrupted opening', async () => {
  const view = fourStageStudy(1, {
    actions: ['chat'],
    canResumeOpening: true,
    roleRun: { status: 'cancelled', failure: null, canRetry: true },
  });
  view.state.collected.first.openedStages = [];
  await mount(view);
  const input = container.querySelector('textarea')!;
  expect(input).not.toBeNull();
  expect(exit()).toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'Why store the list this way?',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="pblV3.send"]')!;
  expect(send?.disabled).toBe(false);
  await act(async () => send.click());
  expect(commands).toMatchObject([{ type: 'chat', text: 'Why store the list this way?' }]);
  const resume = [...container.querySelectorAll('button')].find(
    (b) => b.textContent === 'pblV3.resumeOpening',
  );
  expect(resume?.disabled).toBe(false);
  await act(async () => resume!.click());
  expect(commands).toMatchObject([{ type: 'chat' }, { type: 'begin', resumeOpening: true }]);
});

it.each([
  [0, false, 'advance.plan'],
  [1, false, 'advance.implementAndTest'],
  [2, false, 'advance.recapAndQuiz'],
  [3, true, 'enterMilestone'],
  [3, false, 'finishProject'],
] as const)(
  'keeps the step %i exit outside the avatar status toolbar, milestone handoff=%s',
  async (index, anotherMilestone, label) => {
    mocks.renderCompanion = true;
    const view = fourStageStudy(index, {
      actions: ['next'],
      explainBoard: { whiteboard: null, lastSeq: null },
    });
    if (anotherMilestone) {
      view.milestones!.push({ ...view.milestones![0]!, id: 'second' });
    }
    await mount(view);
    const next = container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion-continue"]',
    )!;
    expect(next.getAttribute('aria-label')).toBe('pblV3.journey.' + label);
    expect(next.querySelector('.pbl-stage-resting-label')?.textContent).toBe('pblV3.next');
    expect(next.querySelector('.pbl-stage-full-label')?.textContent).toBe(next.ariaLabel);
    expect(next.closest('.pbl-avatar-footer')).toBeTruthy();
    expect(next.closest('[data-pbl-tour="companion-handle"]')).toBeNull();
    expect(container.querySelector('[data-face-footer="true"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pbl-avatar-composer"]')).toBeNull();
    await act(async () => next.click());
    expect(commands.map((c) => c.type)).toEqual(['next']);
    expect(
      container
        .querySelector('[data-testid="pbl-companion-avatar"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    await publish({ ...view, revision: 2, actions: [] });
    expect(container.querySelector('[data-face-footer="false"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pbl-companion-continue"]')).toBeNull();
  },
);

// Hold the HTTP receipt while the workspace receives independent stream snapshots.
async function requestTeachingRetry(
  firstResponse: 'received' | 'lost' | 'refused' | 'already started',
  entry: 'retry' | 'resume opening' = 'retry',
) {
  mocks.renderCompanion = true;
  mocks.useRealNarration = true;
  const view = fourStageStudy(1, {
    role: 'planner',
    explainBoard: { whiteboard: null, lastSeq: null },
    roleRun: { status: entry === 'retry' ? 'failed' : 'cancelled', failure: null, canRetry: true },
    canResumeOpening: entry === 'resume opening',
    conversation: [
      {
        id: 'original',
        inputId: 7,
        currentStage: true,
        speaker: 'planner',
        status: entry === 'retry' ? 'failed' : 'cancelled',
        parts: [],
      },
    ],
  });
  await mount(view);
  let snapshot = view;
  const first = Promise.withResolvers<void>();
  const repeated = Promise.withResolvers<void>();
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (!init?.body) return Response.json(snapshot);
    const body = JSON.parse(String(init.body));
    if (body.action === 'open') return Response.json(snapshot);
    commands.push(body.command);
    if (commands.length === 1) {
      await first.promise;
      if (firstResponse === 'lost') throw new TypeError('Connection lost after commit');
      if (firstResponse === 'refused')
        return Response.json(
          { error: { code: 'SANDBOX_CONFLICT', reason: 'PROGRESS_CHANGED' } },
          { status: 409 },
        );
    } else if (body.command.id === commands[0].id) {
      await repeated.promise;
    }
    return Response.json({
      view: snapshot,
      result: firstResponse === 'already started' ? { alreadyStarted: true } : undefined,
    });
  });
  const commandButton = () =>
    container.querySelector<HTMLButtonElement>('[data-status-action="command"]');
  await clickPlayback('[data-testid="pbl-companion-recovery"]');
  expect(commands).toMatchObject([
    entry === 'retry' ? { type: 'retry' } : { type: 'begin', resumeOpening: true },
  ]);
  const reply = {
    id: 'pbl-role-planning:turn-25',
    speaker: 'planner' as const,
    inputId: 7,
    currentStage: true as const,
    status: 'succeeded' as const,
    retryCommandId: commands[0].id,
    parts: [{ kind: 'text' as const, id: 'outline', text: 'Review the outline.' }],
  };
  const completed: LearningView = {
    ...view,
    revision: 2,
    roleRun: { status: 'succeeded', failure: null, canRetry: false },
    conversation: [reply],
  };
  const running: LearningView = {
    ...completed,
    busy: true,
    roleRun: { status: 'running', failure: null, canRetry: false },
    activeTeachingTurn: { sessionId: 'pbl-role-planning', inputSeq: 24 },
    conversation: [{ ...reply, status: 'running' }],
  };
  const show = (next: LearningView) => {
    snapshot = next;
    return publish(next);
  };
  return {
    completed,
    running,
    show,
    commandButton,
    release: () => act(async () => first.resolve()),
    recoverReceipt: () => act(async () => repeated.resolve()),
  };
}

it.each([
  'confirmed before completion',
  'confirmed after completion',
  'lost after live speech',
  'lost after completion',
] as const)(
  'voices the retried reply exactly once through the workspace command receipt (%s)',
  async (order) => {
    const lost = order.startsWith('lost');
    const trial = await requestTeachingRetry(lost ? 'lost' : 'received');
    vi.useFakeTimers();
    const advance = () => act(async () => vi.advanceTimersByTime(350));
    try {
      const heardLive = order === 'lost after live speech';
      if (heardLive) {
        await trial.show(trial.running);
        await advance();
        expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
      }
      if (order === 'confirmed before completion') await trial.release();
      await trial.show(trial.completed);
      await advance();
      if (order !== 'confirmed before completion') {
        expect(mocks.speak).toHaveBeenCalledTimes(heardLive ? 1 : 0);
        await trial.release();
        await advance();
      }
      if (lost) {
        expect(mocks.speak).toHaveBeenCalledTimes(heardLive ? 1 : 0);
        expect(trial.commandButton()?.disabled).toBe(false);
        await act(async () => trial.commandButton()!.click());
        expect(commands).toEqual([commands[0], commands[0]]);
        await advance();
        expect(mocks.speak).toHaveBeenCalledTimes(heardLive ? 1 : 0);
        await trial.recoverReceipt();
        await advance();
      }
      expect(trial.commandButton()).toBeNull();
      expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
      await trial.show({ ...trial.completed, revision: 3 });
      await advance();
      expect(mocks.speak).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['another input', 'next stage', 'reload'] as const)(
  'keeps an unheard reply at rest after a lost receipt and %s',
  async (change) => {
    const trial = await requestTeachingRetry('lost');
    vi.useFakeTimers();
    try {
      await trial.show(trial.completed);
      await trial.release();
      expect(trial.commandButton()?.disabled).toBe(false);
      if (change === 'reload') {
        await act(async () => root!.render(null));
        await act(async () => root!.render(createElement(PBLV3Workspace, { sceneId: 'scene' })));
        expect(trial.commandButton()).toBeNull();
        expect(commands).toHaveLength(1);
      } else {
        const next: LearningView =
          change === 'another input'
            ? {
                ...trial.completed,
                revision: 3,
                conversation: [
                  ...trial.completed.conversation!,
                  {
                    id: 'pbl-role-planning:user-32',
                    inputId: 32,
                    speaker: 'user',
                    currentStage: true,
                    parts: [{ kind: 'text', id: 'question', text: 'What comes next?' }],
                  },
                ],
              }
            : fourStageStudy(2, {
                id: trial.completed.id,
                revision: 3,
                role: 'coder',
                explainBoard: trial.completed.explainBoard,
                conversation: [],
              });
        await trial.show(next);
        const retained = trial.commandButton();
        if (retained && !retained.disabled) {
          await act(async () => retained.click());
          expect(commands).toEqual([commands[0], commands[0]]);
          await trial.recoverReceipt();
        }
        // Even if the old transcript becomes current again, its recovered receipt has expired.
        await trial.show({ ...trial.completed, revision: 4 });
      }
      await act(async () => vi.advanceTimersByTime(750));
      expect(mocks.speak).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('pauses an already speaking retry locally even when its acknowledgement was lost', async () => {
  const trial = await requestTeachingRetry('lost');
  vi.useFakeTimers();
  try {
    await trial.show(trial.running);
    await act(async () => vi.advanceTimersByTime(350));
    await trial.release();
    expect(mocks.speak).toHaveBeenCalledOnce();
    const stop = container.querySelector<HTMLButtonElement>('[data-stop]')!;
    expect(stop.disabled).toBe(false);
    await act(async () => stop.click());
    expect(commands.map(({ type }) => type)).toEqual(['retry']);
    await trial.show({ ...trial.completed, revision: 3 });
    await act(async () => vi.advanceTimersByTime(750));
    expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
  } finally {
    vi.useRealTimers();
  }
});

it('discards the refused command at a progress conflict and offers a fresh teaching retry', async () => {
  const trial = await requestTeachingRetry('refused');
  await trial.release();
  expect(trial.commandButton()).toBeNull();
  const fresh = container.querySelector<HTMLButtonElement>(
    '[data-testid="pbl-companion-recovery"]',
  )!;
  expect(fresh.disabled).toBe(false);
  await act(async () => fresh.click());
  expect(commands.map(({ type }) => type)).toEqual(['retry', 'retry']);
  expect(commands[1].id).not.toBe(commands[0].id);
  vi.useFakeTimers();
  try {
    // The new request must not authorize a snapshot tagged with the refused request.
    await trial.show(trial.completed);
    await act(async () => vi.advanceTimersByTime(750));
    expect(mocks.speak).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['next input', 'next stage'] as const)(
  'keeps narrating the %s when an earlier retry acknowledgement arrives after the stream',
  async (scope) => {
    const trial = await requestTeachingRetry('received');
    const next =
      scope === 'next stage'
        ? fourStageStudy(2, {
            id: trial.running.id,
            role: 'coder',
            explainBoard: trial.running.explainBoard,
          })
        : trial.running;
    vi.useFakeTimers();
    try {
      await trial.show({
        ...next,
        busy: true,
        roleRun: trial.running.roleRun,
        conversation: [
          {
            ...trial.running.conversation![0],
            id: 'next-attempt',
            inputId: scope === 'next input' ? 8 : 7,
            speaker: scope === 'next stage' ? 'coder' : 'planner',
            retryCommandId: undefined,
          },
        ],
      });
      await readFor(350);
      expect(mocks.speak).toHaveBeenCalledOnce();
      await trial.release();
      await readFor(350);
      expect(mocks.speak).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['received', 'already started'] as const)(
  'voices a completed opening only when the resume command produced it (%s)',
  async (receipt) => {
    const trial = await requestTeachingRetry(receipt, 'resume opening');
    const reply = trial.completed.conversation![0];
    vi.useFakeTimers();
    try {
      await trial.show({
        ...trial.completed,
        conversation: [
          { ...reply, retryCommandId: receipt === 'received' ? reply.retryCommandId : undefined },
        ],
      });
      await readFor(350);
      expect(mocks.speak).not.toHaveBeenCalled();
      await trial.release();
      await readFor(350);
      if (receipt === 'already started') {
        expect(mocks.speak).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(['Review the outline.']);
      expect(container.querySelector('[data-stop]')).not.toBeNull();
      mocks.voiceEnded = true;
      await readFor(4000);
      expect(container.querySelector('[data-stop]')).toBeNull();
      expect(mocks.speak).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('runs and retests from the avatar during narration, and offers recap after the recorded pass', async () => {
  mocks.renderCompanion = true;
  mocks.narrationPlaying = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    busy: true,
    actions: ['edit'],
  });
  await mount(view);
  const compact = () => container.querySelector('[data-testid="pbl-companion"]');
  const action = (id: string) =>
    compact()?.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(compact()).toBeTruthy();
  expect(action('pbl-companion-task')).toBeFalsy();
  expect(action('pbl-run-tests')).toBeFalsy();
  await publish({ ...view, revision: 2, busy: false, actions: ['edit', 'chat', 'evaluate'] });
  expect(action('pbl-run-tests')?.getAttribute('aria-label')).toBe('pblV3.runTests');
  expect(action('pbl-run-tests')!.closest('[data-pbl-tour="companion-handle"]')).toBeTruthy();
  await act(async () => action('pbl-run-tests')!.click());
  expect(commands).toEqual([expect.objectContaining({ type: 'evaluate' })]);
  expect(compact()).toBeTruthy();

  await publish({
    ...view,
    revision: 3,
    busy: false,
    testedVersion: 'current',
    actions: ['edit', 'chat', 'next'],
  });
  expect(action('pbl-run-tests')).toBeFalsy();
  expect(action('pbl-companion-continue')?.disabled).toBe(false);
  await publish({
    ...view,
    revision: 4,
    busy: false,
    testedVersion: 'changed',
    actions: ['edit', 'chat', 'evaluate'],
  });
  expect(action('pbl-companion-continue')).toBeFalsy();
  expect(action('pbl-run-tests')?.getAttribute('aria-label')).toBe('pblV3.testResult.retest');
  await act(async () => mocks.dirty(true));
  expect(action('pbl-run-tests')).toBeFalsy();
  await act(async () => mocks.dirty(false));
  await act(async () => action('pbl-run-tests')!.click());
  expect(commands.map(({ type }) => type)).toEqual(['evaluate', 'evaluate']);
  expect(compact()).toBeTruthy();
});

it('keeps the coder build out of student test controls until a recovery action is available', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    busy: true,
    actions: [],
    evaluation: { id: 'coder-build', purpose: 'compile', state: 'running', stdout: '', stderr: '' },
  });
  await mount(view);
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(button('pbl-companion')).toBeTruthy();
  expect(button('pbl-run-tests')).toBeNull();
  await act(async () => button('pbl-companion-avatar')!.click());
  expect(button('pbl-test-summary')).toBeNull();
  await act(async () => button('pbl-assistant-close')!.click());
  await publish({
    ...view,
    revision: 2,
    busy: false,
    evaluation: { ...view.evaluation!, state: 'unavailable' },
  });
  expect(button('pbl-run-tests')?.ariaLabel).toBe('pblV3.testResult.retryCollect');
  await act(async () => button('pbl-run-tests')!.click());
  expect(commands).toEqual([
    expect.objectContaining({ type: 'collect', evaluationId: 'coder-build' }),
  ]);
});

it.each(['repair', 'retry'] as const)(
  'shows the partial test result before the learner chooses %s',
  async (type) => {
    mocks.renderCompanion = true;
    const view = fourStageStudy(2, {
      explainBoard: { whiteboard: null, lastSeq: null },
      actions: ['edit', 'chat'],
      testedVersion: 'current',
      repairAction: { type, evaluationId: 'failed' },
    });
    view.state.collected.first.tests = {
      id: 'failed',
      status: 'failed',
      evaluator: 'sandbox-command',
      milestoneId: 'first',
      stageIndex: 2,
      revision: { id: 'files', provider: 'sandbox', createdAt: '' },
      decisionRecordIds: [],
      startedAt: '',
      completedAt: '',
      publicDiagnostics: {
        kind: 'assertion',
        summary: 'Some checks failed.',
        reportGenerated: true,
        caseResults: Array.from({ length: 7 }, (_, index) => ({
          id: String(index),
          label: `Check ${index + 1}`,
          passed: index < 5,
        })),
      },
    };
    await mount(view);
    const companion = container.querySelector('[data-testid="pbl-companion"]')!;
    const result = companion.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion-test-result"]',
    )!;
    expect(result.textContent).toContain('5/7 passed');
    expect(result.dataset.tone).toBe('danger');
    expect(result.title).toContain('pblV3.testResult.failed');
    expect(!!companion.querySelector('[data-testid="pbl-companion-recovery"]')).toBe(
      type === 'retry',
    );
    expect(companion.querySelector('[data-testid="pbl-run-tests"]')).toBeNull();
    await act(async () => result.click());
    expect(container.querySelector('[data-testid="pbl-test-summary"]')?.textContent).toContain(
      '5/7 passed',
    );
    expect(container.querySelector('[data-testid="pbl-test-details"]')?.textContent).toContain(
      'Check 7',
    );
    expect(commands).toEqual([]);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-test-repair"]')!.click(),
    );
    expect(commands).toEqual([expect.objectContaining({ type, evaluationId: 'failed' })]);

    // Even if a view carries the old receipt during a version change, it cannot label the new code.
    await publish({
      ...view,
      revision: 2,
      testedVersion: 'changed',
      repairAction: undefined,
      actions: ['edit', 'chat', 'evaluate'],
    });
    expect(
      container.querySelector('[data-testid="pbl-test-summary"]')?.getAttribute('data-state'),
    ).toBe('changed');
    expect(
      container.querySelector('[data-testid="pbl-test-details"]')?.getAttribute('data-state'),
    ).toBe('changed');
    expect(container.textContent).not.toContain('5/7 passed');
  },
);

it('retires the planner caption as soon as the compact avatar changes to the coder', async () => {
  mocks.renderCompanion = true;
  const { planner } = discussionToPlanner();
  const ready: LearningView = {
    ...planner,
    planApprovalHash: 'approved-version',
    needsOpening: false,
    actions: ['chat', 'next'],
  };
  await mount(ready);
  const caption = () => container.querySelector('.pbl-compact-status')?.textContent;
  expect(caption()).toContain('pblV3.compactActivity.planReady');
  const coder = fourStageStudy(2, {
    id: ready.id,
    revision: ready.revision + 1,
    explainBoard: ready.explainBoard,
    busy: true,
    actions: ['edit'],
    roleRun: { status: 'queued', failure: null, canRetry: false },
  });
  await publish(coder);
  expect(caption()).toContain('pblV3.compactActivity.preparing');
  expect(caption()).not.toContain('pblV3.compactActivity.planReady');
});

it('shows the current test run inside the closed drawer trigger before the result arrives', async () => {
  const view = fourStageStudy(2, { actions: ['chat', 'edit', 'evaluate'] });
  const status = () =>
    container.querySelector('[data-pbl-tour="task-trigger"] [data-testid="pbl-test-summary"]');
  await mount(view);
  expect(status()?.getAttribute('data-state')).toBe('idle');
  await publish({
    ...view,
    actions: ['chat'],
    revision: 2,
    evaluation: {
      id: 'test-in-flight',
      state: 'running',
      stdout: '',
      stderr: '',
    },
  });
  expect(status()?.getAttribute('data-state')).toBe('running');
  expect(container.querySelector('[data-testid="pbl-test-details"]')).toBeNull();
  expect(commands).toEqual([]);
});

it('recovers the existing test result from the compact avatar without starting another test', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    actions: ['edit', 'chat'],
    application: { title: 'Project preview', description: 'Current work' },
    evaluation: { id: 'formal-1', state: 'running', stdout: '', stderr: '' },
  });
  await mount(view);
  expect(container.querySelector('[data-testid="pbl-application-launching"]')).toBeNull();
  const run = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion"] [data-testid="pbl-run-tests"]',
    )!;
  expect(run().disabled).toBe(true);
  expect(run().getAttribute('aria-label')).toBe('pblV3.testResult.running');
  await publish({
    ...view,
    revision: 2,
    evaluation: { ...view.evaluation!, state: 'unavailable' },
  });
  expect(run().disabled).toBe(false);
  expect(run().getAttribute('aria-label')).toBe('pblV3.testResult.retryCollect');
  await act(async () => run().click());
  expect(commands).toEqual([
    expect.objectContaining({ type: 'collect', evaluationId: 'formal-1' }),
  ]);
});

it('retries a failed collection only once per click and still collects the next completed run', async () => {
  mocks.renderCompanion = true;
  const view = fourStageStudy(2, {
    explainBoard: { whiteboard: null, lastSeq: null },
    actions: ['edit', 'chat'],
    evaluation: { id: 'formal-1', state: 'exited', stdout: '', stderr: '' },
  });
  await mount(view, 'COLLECT_UNAVAILABLE', undefined, 'collect');
  const retry = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="pbl-companion"] [data-testid="pbl-run-tests"]',
    )!;
  const attempts = () => commands.map(({ type, evaluationId }) => [type, evaluationId]);
  expect(attempts()).toEqual([['collect', 'formal-1']]);
  expect(retry().getAttribute('aria-label')).toBe('pblV3.testResult.retryCollect');
  await act(async () => retry().click());
  expect(attempts()).toEqual([
    ['collect', 'formal-1'],
    ['collect', 'formal-1'],
  ]);
  expect(retry().disabled).toBe(false);
  view.evaluation = { ...view.evaluation!, id: 'formal-2' };
  await publish({ ...view, revision: 2 });
  expect(attempts()).toEqual([
    ['collect', 'formal-1'],
    ['collect', 'formal-1'],
    ['collect', 'formal-2'],
  ]);
});

function stoppedReplyView(text: string) {
  const turn = { sessionId: 'pbl-role-mentor', inputSeq: 2 };
  const id = turn.sessionId + ':turn-3';
  const part = { kind: 'text' as const, id: 'body', text };
  const entry = {
    id,
    inputId: turn.inputSeq,
    speaker: 'mentor' as const,
    currentStage: true as const,
    parts: [part],
  };
  const view = fourStageStudy(3, {
    role: entry.speaker,
    actions: ['chat'],
    roleRun: {
      status: 'cancelled',
      canRetry: true,
      failure: null,
      pausedByLearner: true,
      pausedTurn: turn,
    },
    explainBoard: { whiteboard: null, lastSeq: null },
    conversation: [{ ...entry, status: 'cancelled', pausedByLearner: true }],
  });
  return { entry, part, view };
}

it.each([true, false])(
  'reserves the existing failed bubble only with a recoverable answer=%s',
  async (recoverable) => {
    mocks.renderCompanion = true;
    mocks.renderTranscript = true;
    const entry = {
      id: 'pbl-role-planner:turn-6',
      inputId: 3,
      currentStage: true as const,
      speaker: 'planner' as const,
      status: 'failed' as const,
      parts: recoverable ? [{ kind: 'text' as const, id: 'partial', text: 'First compare.' }] : [],
    };
    const view = fourStageStudy(1, {
      role: 'planner',
      roleRun: { status: 'failed', failure: 'timeout', canRetry: true },
      explainBoard: { whiteboard: null, lastSeq: null },
      conversation: [entry],
    });
    const held = Promise.withResolvers<void>();
    await mount(view, undefined, held.promise, 'retry');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!.click(),
    );
    const row = container.querySelector(`[data-turn-id="${entry.id}"]`)!;
    expect(row.textContent).toContain('pblV3.run.unavailable');
    const action = container.querySelector<HTMLButtonElement>('.pbl-recovery-notice button')!;
    await act(async () => action.click());
    expect(commands[0]?.type).toBe('retry');
    expect(container.querySelector('[data-turn-id="queued"]') !== null).toBe(!recoverable);
    expect(container.querySelector(`[data-turn-id="${entry.id}"]`)).toBe(row);
    await act(async () => held.resolve());
  },
);

it.each(['muted text', 'thinking only'])(
  'releases a completed continuation without audio (%s)',
  async (kind) => {
    mocks.renderCompanion = true;
    mocks.renderTranscript = true;
    mocks.useRealNarration = true;
    mocks.voiceEnded = true;
    const { view: paused, entry: reply, part: first } = stoppedReplyView('Consider this.');
    await mount(paused);
    await clickPlayback('[data-testid="pbl-companion-avatar"]');
    vi.useFakeTimers();
    try {
      await clickPlayback('[data-resume-reply]');
      const part =
        kind === 'muted text'
          ? { kind: 'text' as const, id: 'ending', text: 'The next step.' }
          : { kind: 'thinking' as const, id: 'thinking', text: 'Check a possibility.' };
      await publish({
        ...paused,
        revision: 2,
        roleRun: null,
        conversation: [
          {
            ...reply,
            parts: [first, part],
            status: 'succeeded',
            retryCommandId: commands[0].id,
            continuationStart: 1,
          },
        ],
      });
      await readFor(4000);
      const row = container.querySelector(`[data-turn-id="${reply.id}"]`)!;
      expect(row.textContent).toContain(first.text);
      if (part.kind === 'thinking') {
        const button = row.querySelector<HTMLButtonElement>(
          '[data-testid="workbench-thinking-bar"] button',
        )!;
        expect(button.getAttribute('aria-expanded')).toBe('false');
        expect(button.textContent).not.toContain(part.text);
        await act(async () => button.click());
      }
      expect(row.textContent).toContain(part.text);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('discards a pending continuation when the stage changes even if the mentor stays the same', async () => {
  mocks.renderCompanion = true;
  mocks.renderTranscript = true;
  const { view, entry: reply, part } = stoppedReplyView('Start. Still buffered.');
  const cursor = { replyId: reply.id, partId: part.id, offset: 'Start.'.length };
  await mount(view);
  await clickPlayback('[data-testid="pbl-companion-avatar"]');
  await clickPlayback('[data-resume-reply]');
  const retryCommandId = commands[0].id;
  const lateProgress = mocks.told;
  const next = fourStageStudy(0, {
    id: view.id,
    revision: 2,
    role: 'mentor',
    explainBoard: view.explainBoard,
    conversation: [],
    actions: ['chat'],
  });
  await publish(next);
  await act(async () => lateProgress({ id: reply.id, retryCommandId, part: 0, said: 0, cursor }));
  await publish({
    ...view,
    revision: 3,
    roleRun: null,
    conversation: [
      {
        ...reply,
        status: 'succeeded',
        continuationStart: 1,
        retryCommandId,
      },
    ],
  });
  expect(container.querySelector('.pbl-teaching-prose')?.textContent).toBe(part.text);
});

const playbackButton = (selector: string) => container.querySelector<HTMLButtonElement>(selector);
async function clickPlayback(selector: string) {
  const button = playbackButton(selector);
  expect(button?.disabled, selector).toBe(false);
  await act(async () => button!.click());
}
const readFor = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

async function typeQuestion(value: string) {
  const field = container.querySelector<HTMLTextAreaElement>(
    '[data-testid="pbl-learner-composer"] textarea',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field,
      value,
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return field;
}

function liveReadingView(board = true) {
  mocks.renderCompanion = board;
  mocks.renderTranscript = true;
  mocks.useRealNarration = true;
  const turn = { sessionId: 'planner', inputSeq: 7 };
  const entry = {
    id: 'planner:turn-8',
    inputId: 7,
    speaker: 'planner' as const,
    currentStage: true as const,
    status: 'running' as const,
    parts: [
      { kind: 'text' as const, id: 'sentence', text: 'Compare both designs before choosing.' },
    ],
  };
  const view = fourStageStudy(1, {
    role: 'planner',
    busy: true,
    activeTeachingTurn: turn,
    roleRun: { status: 'running', canRetry: false, failure: null, turn },
    actions: ['chat'],
    conversation: [entry],
    explainBoard: board ? { whiteboard: null, lastSeq: null } : undefined,
  });
  return { turn, entry, view };
}

it.each([false, true])(
  'shows live thinking before speech without advancing prose or the board (companion: %s)',
  async (companion) => {
    vi.useFakeTimers();
    try {
      const { view, entry } = liveReadingView(companion);
      const first = {
        kind: 'thinking' as const,
        id: 'first',
        text: 'A short note.',
        startedAt: 100,
        streaming: true,
      };
      view.conversation = [{ ...entry, parts: [first] }];
      await mount(view);
      if (companion) await clickPlayback('[data-testid="pbl-companion-avatar"]');
      const cards = () => container.querySelectorAll('[data-testid="workbench-thinking-bar"]');
      const prose = () => container.querySelector('.pbl-teaching-prose')?.textContent;
      const board = () => container.querySelector('[data-testid="pbl-explain-board"]');
      await readFor(200);
      expect(cards()).toHaveLength(1);
      const card = cards()[0]!;
      expect(card.getAttribute('data-streaming')).toBe('true');
      expect(card.textContent).not.toContain(first.text);
      const toggle = card.querySelector('button')!;
      await act(async () => toggle.click());
      expect(card.textContent).toContain(first.text);
      const finished = {
        ...first,
        streaming: false,
        endedAt: 2100,
        actionTool: { id: 'draw', name: 'wb_open' },
      };
      await publish({ ...view, revision: 2, conversation: [{ ...entry, parts: [finished] }] });
      expect(cards()[0]).toBe(card);
      expect(card.hasAttribute('data-streaming')).toBe(false);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      await act(async () => toggle.click());
      expect(toggle.textContent).toBe('workbench.thinking.doneWithDuration');
      expect(card.textContent).not.toContain(first.text);
      expect(mocks.speak).not.toHaveBeenCalled();
      expect(prose()).toBeUndefined();
      const speech = { ...entry.parts[0]!, text: 'Consider both options. '.repeat(8).trim() };
      const next = {
        kind: 'thinking' as const,
        id: 'second',
        text: '**Not a public summary**',
        streaming: false,
        // A replay can reuse a call ID whose earlier receipt is still visible.
        actionTool: { id: 'draw', name: 'wb_open' },
      };
      await publish({
        ...view,
        revision: 3,
        conversation: [
          {
            ...entry,
            parts: [
              finished,
              speech,
              {
                kind: 'tool',
                id: 'draw',
                action: 'board',
                name: 'wb_open',
                status: 'succeeded',
                display: { op: 'open' },
              },
              next,
            ],
          },
        ],
      });
      await readFor(500);
      expect(prose()?.length).toBeGreaterThan(0);
      expect(prose()!.length).toBeLessThan(speech.text.length);
      expect(toggle.textContent).not.toContain('workbench.tool.label.openBoard');
      expect(cards()).toHaveLength(1);
      expect(board()).toBeNull();
      await readFor(15000);
      expect(cards()).toHaveLength(2);
      expect(toggle.textContent).toContain('workbench.tool.label.openBoard');
      expect(cards()[1]?.textContent).toBe('workbench.thinking.done');
      await act(async () => cards()[1]!.querySelector('button')!.click());
      expect(cards()[1]?.querySelector('pre')?.textContent).toBe(next.text);
      if (companion) expect(board()).not.toBeNull();
      // The text-only workbench uses the same reader without mounting TTS.
      expect(mocks.speak.mock.calls.map(([, , text]) => text)).toEqual(
        companion ? [speech.text] : [],
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

it('keeps the visible thinking prefix when a learner pauses and asks before the first sentence', async () => {
  vi.useFakeTimers();
  try {
    const { view, entry, turn } = liveReadingView();
    const card = { kind: 'thinking' as const, id: 'card', text: 'Note', streaming: true };
    view.conversation = [{ ...entry, parts: [card] }];
    const held = Promise.withResolvers<void>();
    await mount(view, undefined, held.promise, 'chat');
    await clickPlayback('[data-testid="pbl-companion-avatar"]');
    await readFor(180);
    await clickPlayback('[data-testid="workbench-thinking-bar"] button');
    await clickPlayback('[data-stop]');
    await publish({
      ...view,
      revision: 2,
      conversation: [{ ...entry, parts: [{ ...card, text: 'Note expanded' }, ...entry.parts] }],
    });
    await readFor(1000);
    expect(container.querySelector('[data-testid="workbench-thinking-bar"] pre')?.textContent).toBe(
      card.text,
    );
    expect(container.querySelector('.pbl-teaching-prose')).toBeNull();
    expect(mocks.speak).not.toHaveBeenCalled();
    await typeQuestion('Can you give a smaller example?');
    await clickPlayback('[aria-label="pblV3.send"]');
    expect(commands).toMatchObject([
      {
        type: 'chat',
        expectedTurn: turn,
        displayCursor: { replyId: entry.id, partId: card.id, offset: card.text.length },
      },
    ]);
    await act(async () => held.resolve());
  } finally {
    vi.useRealTimers();
  }
});

it('waits for the current code line after a late file listing and a reading pause', async () => {
  vi.useFakeTimers();
  try {
    const { view, entry } = liveReadingView();
    const target = { path: 'example.ts', line: 2, pointer: 'spotlight' } as const;
    view.files = ['PLAN.md'];
    view.conversation = [
      {
        ...entry,
        parts: [
          {
            kind: 'tool',
            id: 'open',
            name: 'wb_open',
            action: 'board',
            status: 'succeeded',
            display: { op: 'open' },
          },
          {
            kind: 'tool',
            id: 'point',
            name: 'point_at_code',
            action: 'board',
            status: 'succeeded',
            display: { op: 'point', target },
          },
          { kind: 'text', id: 'explain', text: 'Follow the next line. '.repeat(10) },
        ],
      },
    ];
    await mount(view);
    const board = () => container.querySelector('[data-testid="pbl-explain-board"]');
    await readFor(1700);
    expect(board()).not.toBeNull();
    await publish({ ...view, revision: 2, files: [...view.files, target.path] });
    expect(board()).not.toBeNull();
    await clickPlayback('[data-stop]');
    await act(async () => mocks.showCodeLine(true));
    expect(board()).not.toBeNull();
    // The learner scrolls back to the preview while reading is paused.
    await act(async () => mocks.showCodeLine(false));
    await clickPlayback('[data-resume-reply]');
    expect(board()).not.toBeNull();
    await act(async () => mocks.showCodeLine(true));
    expect(board()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  'hands off to the measured preview at the reading position (pause: %s)',
  async (pause) => {
    vi.useFakeTimers();
    try {
      const { view, entry } = liveReadingView();
      view.environmentId = 'environment';
      view.application = { title: 'Preview', description: 'Running application' };
      const idle = {
        ...view,
        busy: false,
        roleRun: null,
        activeTeachingTurn: undefined,
        conversation: [],
      };
      await mount(idle);
      const frame = await showRunningPreview(idle);
      const posts = vi.spyOn(frame.contentWindow!, 'postMessage');
      view.conversation = [
        {
          ...entry,
          parts: [
            {
              kind: 'tool',
              id: 'open',
              name: 'wb_open',
              action: 'board',
              status: 'succeeded',
              display: { op: 'open' },
            },
            {
              kind: 'tool',
              id: 'point',
              name: 'point_at_preview',
              action: 'board',
              status: 'succeeded',
              display: { op: 'point', target: { selector: '#start', pointer: 'spotlight' } },
            },
            { kind: 'text', id: 'explain', text: 'Look at the details. '.repeat(30) },
          ],
        },
      ];
      await showRunningPreview({ ...view, revision: 2 });
      const board = () => container.querySelector('[data-testid="pbl-explain-board"]');
      await readFor(1700);
      expect(board()).not.toBeNull();
      if (pause) await clickPlayback('[data-stop]');
      const request = posts.mock.calls
        .map(([data]) => data)
        .findLast((data) => data.type === 'openmaic-preview-measure');
      expect(request).toBeTruthy();
      await sendPreviewRect(frame, request.requestId, { x: 20, y: 20, width: 80, height: 30 });
      if (pause) {
        expect(board()).not.toBeNull();
        await clickPlayback('[data-resume-reply]');
      }
      expect(board()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('offers a reading pause only after a queued reply has an owner', async () => {
  const { view, turn } = liveReadingView();
  view.conversation = [];
  view.activeTeachingTurn = undefined;
  view.roleRun = { status: 'queued', canRetry: false, failure: null };
  await mount(view);
  expect(playbackButton('[data-stop]')).toBeNull();
  await publish({
    ...view,
    revision: 2,
    activeTeachingTurn: turn,
    roleRun: { ...view.roleRun, turn },
  });
  await clickPlayback('[data-stop]');
  await clickPlayback('[data-resume-reply]');
  expect(commands).toEqual([]);
});

it.each(['avatar', 'window', 'docked', 'without board'])(
  'holds only stage advance until the paused opening is displayed after host completion (%s)',
  async (mode) => {
    vi.useFakeTimers();
    try {
      const { view, entry, turn } = liveReadingView(mode !== 'without board');
      view.conversation = [{ ...entry, stageOpening: true }];
      await mount(view);
      if (mode === 'window' || mode === 'docked')
        await clickPlayback('[data-testid="pbl-companion-avatar"]');
      if (mode === 'docked') await clickPlayback('[data-testid="pbl-assistant-dock"]');
      await readFor(240);
      const stop = playbackButton('[data-stop]')!;
      if (mode === 'avatar') expect(stop.closest('[inert]')).toBeNull();
      await clickPlayback('[data-stop]');
      const final = entry.parts[0].text + ' Then explain your choice.';
      await publish({
        ...view,
        revision: 2,
        busy: false,
        actions: ['chat', 'next'],
        activeTeachingTurn: undefined,
        roleRun: { status: 'succeeded', canRetry: false, failure: null, turn },
        conversation: [
          {
            ...entry,
            stageOpening: true,
            status: 'succeeded',
            parts: [{ ...entry.parts[0], text: final }],
          },
        ],
      });
      if (mode === 'avatar') {
        expect(playbackButton('[data-testid="pbl-companion-continue"]')).toBeNull();
        await clickPlayback('[data-testid="pbl-companion-avatar"]');
      }
      const row = container.querySelector('[data-turn-id="planner:turn-8"]')!;
      const prose = () => row.querySelector('.pbl-teaching-prose')?.textContent;
      const prefix = prose();
      expect(prefix?.length).toBeGreaterThan(0);
      expect(prefix!.length).toBeLessThan(entry.parts[0].text.length);
      await readFor(6000);
      expect(prose()).toBe(prefix);
      expect(exit()).toBeNull();
      expect(container.querySelector('.pbl-recovery-notice')).toBeNull();
      await clickPlayback('[data-resume-reply]');
      await readFor(8000);
      expect(prose()).toBe(final);
      expect(exit()?.disabled).toBe(false);
      expect(container.querySelector('[data-turn-id="planner:turn-8"]')).toBe(row);
      expect(container.querySelector('[data-stop], [data-resume-reply]')).toBeNull();
      if (mode === 'avatar') {
        await clickPlayback('[data-testid="pbl-assistant-close"]');
        expect(playbackButton('[data-testid="pbl-companion-continue"]')?.disabled).toBe(false);
      }
      expect(commands).toEqual([]);
      if (mode === 'without board') expect(mocks.speak).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('offers stage advance once the opening text is visible even with a trailing tool and a failed voice', async () => {
  mocks.renderCompanion = true;
  mocks.narrationFailed = true;
  const text = 'Both designs use a list.';
  const view = fourStageStudy(1, {
    role: 'planner',
    explainBoard: { whiteboard: null, lastSeq: null },
    conversation: [
      {
        id: 'opening',
        speaker: 'planner',
        stageOpening: true,
        currentStage: true,
        status: 'succeeded',
        parts: [
          { kind: 'text', id: 'explain', text },
          { kind: 'tool', id: 'read', action: 'read', name: 'read_file', status: 'succeeded' },
        ],
      },
    ],
  });
  await mount(view);
  const advance = () => playbackButton('[data-testid="pbl-companion-continue"]');
  expect(advance()?.disabled).toBe(false); // Restored history is fully displayed.
  await act(async () => mocks.told({ id: 'opening', part: 0, said: 0.2 }));
  expect(advance()).toBeNull();
  await act(async () => mocks.told({ id: 'opening', part: 0, said: 1 }));
  expect(playbackButton('[data-testid="pbl-narration-retry"]')).not.toBeNull();
  expect(advance()?.disabled).toBe(false);
});

it('offers the final question choices only after the learner resumes and reaches the question', async () => {
  vi.useFakeTimers();
  try {
    const { view, entry, turn } = liveReadingView();
    const held = Promise.withResolvers<void>();
    await mount(view, undefined, held.promise, 'chat');
    await clickPlayback('[data-testid="pbl-companion-avatar"]');
    await readFor(240);
    await clickPlayback('[data-stop]');
    const visible = () =>
      container.querySelector('[data-turn-id="planner:turn-8"] .pbl-teaching-prose')?.textContent;
    const suggestion = () => playbackButton('[data-testid="pbl-reply-suggestions"] button');
    const prefix = visible();
    const question = 'Which example would you like to discuss?';
    const final = entry.parts[0].text + ' ' + question;
    await publish({
      ...view,
      revision: 2,
      busy: false,
      activeTeachingTurn: undefined,
      roleRun: { status: 'succeeded', canRetry: false, failure: null, turn },
      suggestionTurn: { kind: 'follow-up', inputId: entry.inputId },
      conversation: [
        {
          ...entry,
          status: 'succeeded',
          parts: [
            { ...entry.parts[0], text: final },
            {
              kind: 'tool',
              id: 'cue',
              name: 'cue_user',
              action: 'tool',
              status: 'succeeded',
              args: { options: ['Trace an example', 'Compare both designs'] },
            },
          ],
        },
      ],
    });
    await readFor(6000);
    expect(visible()).toBe(prefix);
    expect(suggestion()).toBeNull();
    await clickPlayback('[data-resume-reply]');
    await readFor(120);
    expect(visible()).not.toContain(question);
    expect(suggestion()).toBeNull();
    await readFor(12000);
    expect(visible()).toContain(question);
    const draft = 'I also have my own question.';
    const field = await typeQuestion(draft);
    expect(suggestion()?.textContent).toBe('Trace an example');
    await clickPlayback('[data-testid="pbl-reply-suggestions"] button');
    await act(async () => held.resolve());
    expect(commands).toMatchObject([{ type: 'chat', text: 'Trace an example' }]);
    expect(field.value).toBe(draft);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['resume', 'retry', 'retry while reading', 'ask', 'recover the required opening'] as const)(
  'keeps a paused partial answer when the host fails, then lets the learner %s',
  async (choice) => {
    vi.useFakeTimers();
    try {
      const { view, entry, turn } = liveReadingView();
      if (choice === 'recover the required opening') {
        view.state.collected.first.openedStages = [];
        view.actions = [];
      }
      const held = Promise.withResolvers<void>();
      await mount(view, undefined, held.promise, choice === 'ask' ? 'chat' : 'retry');
      await clickPlayback('[data-testid="pbl-companion-avatar"]');
      await readFor(240);
      await clickPlayback('[data-stop]');
      const row = container.querySelector('[data-turn-id="planner:turn-8"]')!;
      const visible = () =>
        Array.from(row.querySelectorAll('.pbl-teaching-prose'), (p) => p.textContent).join(' ');
      const prefix = visible();
      expect(prefix.length).toBeGreaterThan(0);
      expect(prefix.length).toBeLessThan(entry.parts[0].text.length);
      const final = 'The unfinished drawing is still saved.';
      const partial = {
        ...entry,
        status: 'failed' as const,
        parts: [...entry.parts, { kind: 'text' as const, id: 'saved', text: final }],
      };
      const failed = {
        ...view,
        revision: 2,
        busy: false,
        activeTeachingTurn: undefined,
        roleRun: { status: 'failed' as const, failure: 'timeout' as const, canRetry: true, turn },
        conversation: [partial],
      };
      await publish(failed);
      await readFor(6500);
      expect(visible()).toBe(prefix);
      expect(container.querySelector('.pbl-recovery-notice button')).not.toBeNull();
      expect(commands).toEqual([]);
      if (choice === 'recover the required opening') {
        await typeQuestion('Can I skip ahead?');
        expect(playbackButton('[aria-label="pblV3.send"]')?.disabled).toBe(true);
        expect(commands).toEqual([]);
      } else if (choice === 'resume') {
        await clickPlayback('[data-resume-reply]');
        await readFor(7500);
        expect(visible()).toContain(final);
        expect(container.querySelector('.pbl-recovery-notice button')).not.toBeNull();
        expect(commands).toEqual([]);
      } else if (choice === 'ask') {
        await typeQuestion('How do I change the drawing?');
        await clickPlayback('[aria-label="pblV3.send"]');
        expect(commands).toMatchObject([
          {
            type: 'chat',
            expectedTurn: turn,
            displayCursor: { replyId: entry.id, partId: 'sentence' },
          },
        ]);
      } else {
        if (choice === 'retry while reading') {
          await clickPlayback('[data-resume-reply]');
          await readFor(120);
        }
        await clickPlayback('.pbl-recovery-notice button');
        await readFor(240);
        const atReplacement = visible();
        if (choice === 'retry while reading')
          expect(atReplacement.length).toBeGreaterThan(prefix.length);
        expect(commands).toMatchObject([{ type: 'retry' }]);
        const retryCommandId = commands[0].id;
        const extra = { kind: 'text' as const, id: 'more', text: 'Use the circle next.' };
        const finished = {
          ...failed,
          revision: 3,
          roleRun: {
            status: 'succeeded' as const,
            failure: null,
            canRetry: false,
            turn: { ...turn, inputSeq: 13 },
          },
          conversation: [
            {
              ...partial,
              status: 'succeeded' as const,
              continuationStart: partial.parts.length,
              retryCommandId,
              parts: [...partial.parts, extra],
            },
          ],
        };
        await publish(finished);
        expect(visible()).toBe(atReplacement);
        await act(async () => held.resolve());
        await readFor(90);
        expect(visible().length).toBeGreaterThan(atReplacement.length);
        expect(visible().length).toBeLessThan(entry.parts[0].text.length);
        await readFor(14000);
        expect(visible()).toContain(extra.text);
        expect(container.querySelector('[data-turn-id="planner:turn-8"]')).toBe(row);
        expect(commands).toHaveLength(1);
      }
      await act(async () => held.resolve());
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['running', 'finished', 'rejected'])(
  'submits a new question at the paused cursor when the old request is %s',
  async (outcome) => {
    vi.useFakeTimers();
    try {
      const { view, entry, turn } = liveReadingView();
      await mount(view, outcome === 'rejected' ? 'PROGRESS_CHANGED' : undefined, undefined, 'chat');
      await clickPlayback('[data-testid="pbl-companion-avatar"]');
      await readFor(240);
      await clickPlayback('[data-stop]');
      const prefix = container.querySelector(
        '[data-turn-id="planner:turn-8"] .pbl-teaching-prose',
      )!.textContent!;
      if (outcome === 'finished')
        await publish({
          ...view,
          revision: 2,
          busy: false,
          activeTeachingTurn: undefined,
          roleRun: { status: 'succeeded', canRetry: false, failure: null, turn },
          conversation: [{ ...entry, status: 'succeeded' }],
        });
      const field = await typeQuestion('Explain the second example.');
      expect(commands).toEqual([]);
      await clickPlayback('[aria-label="pblV3.send"]');
      expect(commands).toMatchObject([
        {
          type: 'chat',
          text: 'Explain the second example.',
          expectedTurn: turn,
          displayCursor: { replyId: entry.id, partId: 'sentence' },
        },
      ]);
      const cutoff = commands[0].displayCursor!.offset!;
      expect(entry.parts[0].text.slice(0, cutoff).trimEnd()).toBe(prefix);
      expect(cutoff).toBeLessThan(entry.parts[0].text.length);
      if (outcome === 'rejected') {
        expect(field.value).toBe('Explain the second example.');
        await typeQuestion('');
        await clickPlayback('[data-resume-reply]');
        await readFor(1200);
        expect(container.querySelector('.pbl-teaching-prose')!.textContent!.length).toBeGreaterThan(
          prefix.length,
        );
      } else {
        const question = {
          id: 'planner:user-12',
          inputId: 12,
          commandId: commands[0].id,
          speaker: 'user' as const,
          currentStage: true as const,
          parts: [{ kind: 'text' as const, id: 'q', text: 'Explain the second example.' }],
        };
        await publish({
          ...view,
          revision: 3,
          busy: false,
          activeTeachingTurn: undefined,
          roleRun: null,
          conversation: [
            {
              ...entry,
              status: 'interrupted',
              pausedByLearner: true,
              displayCursor: commands[0].displayCursor,
            },
            question,
            {
              ...entry,
              id: 'planner:turn-13',
              inputId: 12,
              status: 'succeeded',
              parts: [{ kind: 'text', id: 'answer', text: 'Take the second case.' }],
            },
          ],
        });
        await readFor(7000);
        expect(
          container.querySelector('[data-turn-id="planner:turn-8"] .pbl-teaching-prose')!
            .textContent,
        ).toBe(prefix);
        expect(
          container.querySelector('[data-turn-id="planner:turn-13"] .pbl-teaching-prose')!
            .textContent,
        ).toBe('Take the second case.');
        expect(
          mocks.speak.mock.calls.filter(([, , words]) => words === 'Take the second case.'),
        ).toHaveLength(1);
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it('keeps a question drafted on an older busy host and sends ordinary chat once it finishes', async () => {
  vi.useFakeTimers();
  try {
    const { view, entry } = liveReadingView();
    view.roleRun = { status: 'running', canRetry: false, failure: null };
    await mount(view);
    await clickPlayback('[data-testid="pbl-companion-avatar"]');
    await readFor(240);
    await clickPlayback('[data-stop]');
    const field = await typeQuestion('Show me another example.');
    const send = playbackButton('[aria-label="pblV3.send"]')!;
    expect(send.disabled).toBe(true);
    await act(async () => send.click());
    expect(commands).toEqual([]);

    await publish({
      ...view,
      revision: 2,
      busy: false,
      activeTeachingTurn: undefined,
      roleRun: { status: 'succeeded', canRetry: false, failure: null },
      conversation: [{ ...entry, status: 'succeeded' }],
    });
    expect(field.value).toBe('Show me another example.');
    await clickPlayback('[aria-label="pblV3.send"]');
    expect(commands).toMatchObject([{ type: 'chat', text: 'Show me another example.' }]);
    expect(commands[0]).not.toHaveProperty('expectedTurn');
    expect(commands[0]).not.toHaveProperty('displayCursor');
  } finally {
    vi.useRealTimers();
  }
});

it('reuses the first question and its reading cutoff when the receipt is lost', async () => {
  vi.useFakeTimers();
  try {
    const { view, turn, entry } = liveReadingView();
    await mount(view);
    await clickPlayback('[data-testid="pbl-companion-avatar"]');
    await readFor(240);
    await clickPlayback('[data-stop]');
    let observed = view;
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      if (!init?.body) return Response.json(observed);
      const { command } = JSON.parse(String(init.body));
      commands.push(command);
      if (commands.length === 1) throw new TypeError('Connection lost');
      return Response.json({ view: observed });
    });
    const field = await typeQuestion('A new example, please.');
    await clickPlayback('[aria-label="pblV3.send"]');
    expect(field.value).toBe('A new example, please.');
    observed = {
      ...view,
      revision: 2,
      busy: false,
      activeTeachingTurn: undefined,
      roleRun: { status: 'succeeded', canRetry: false, failure: null, turn },
      conversation: [{ ...entry, status: 'succeeded' }],
    };
    await publish(observed);
    await clickPlayback('[aria-label="pblV3.send"]');
    expect(commands).toHaveLength(2);
    expect(commands[1]).toEqual(commands[0]);
    expect(commands[0].displayCursor?.offset).toBeGreaterThan(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  'takes a question at a pre-reply pause (finished meanwhile: %s)',
  async (finished) => {
    const { view, entry, turn } = liveReadingView();
    view.state.collected.first.openedStages = [];
    view.actions = [];
    view.needsOpening = false;
    view.conversation = [];
    await mount(view);
    await clickPlayback('[data-testid="pbl-companion-avatar"]');
    await clickPlayback('[data-stop]');
    if (finished)
      await publish({
        ...view,
        revision: 2,
        busy: false,
        activeTeachingTurn: undefined,
        roleRun: { status: 'succeeded', canRetry: false, failure: null, turn },
        conversation: [{ ...entry, status: 'succeeded' }],
      });
    await typeQuestion('What are we building?');
    await clickPlayback('[aria-label="pblV3.send"]');
    expect(commands).toMatchObject([
      { type: 'chat', expectedTurn: turn, displayCursor: null, text: 'What are we building?' },
    ]);
  },
);
