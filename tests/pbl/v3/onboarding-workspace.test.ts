// @vitest-environment jsdom
import { studyCommand, studyReceipt, studySnapshot } from './study-fixture';
import 'fake-indexeddb/auto';
import { act, createElement, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkbenchSplit } from '@/components/scene-renderers/pbl/v3/workbench-split';
import * as audio from '@/lib/hooks/use-audio-recorder';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningSnapshot } from '@/lib/pbl/v3/event-stream';
import { ONBOARDING_STORAGE_KEY } from '@/lib/pbl/v3/onboarding';
import { sandboxErrorMessage } from '@/lib/sandbox/error-message';

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  status: 'connected',
  reconnect: vi.fn(),
  receive: (_snapshot: LearningSnapshot) => {},
  dirty: (_dirty: boolean) => {},
  message: { begin: vi.fn(), finish: vi.fn(), observe: vi.fn() },
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: mocks.t, locale: 'en-US' }) }));
vi.mock('@/lib/hooks/use-theme', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/lib/store/stage', () => ({ useStageStore: () => 'stage' }));
vi.mock('@/components/scene-renderers/pbl/v3/activity-provider', () => ({
  usePblActivityGeneration: () => 1,
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-learning-stream', () => ({
  useLearningStream: (_id: string, receive: typeof mocks.receive) => {
    mocks.receive = receive;
    return { status: mocks.status, reconnect: mocks.reconnect };
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/use-learner-message', () => ({
  useLearnerMessage: () => mocks.message,
}));
vi.mock('@/components/scene-renderers/pbl/v3/workspace-frame', () => ({
  WorkspaceFrame: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-split', () => ({
  WorkbenchSplit: ({
    workspace,
    application,
    assistant,
    overlay,
    showAssistant,
    showApplication,
  }: Parameters<typeof WorkbenchSplit>[0]) =>
    createElement(
      'div',
      null,
      workspace,
      showApplication && application,
      overlay,
      showAssistant && assistant,
    ),
}));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-panel', () => ({
  LearningWorkbenchPanel: ({ onDirtyChange }: { onDirtyChange: typeof mocks.dirty }) => {
    mocks.dirty = onDirtyChange;
    return null;
  },
}));
vi.mock('@/components/scene-renderers/pbl/v3/task-dock', () => ({
  TaskDock: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/scene-renderers/pbl/v3/learning-panels', () => ({
  LearningPanels: () => null,
}));
vi.mock('@/components/scene-renderers/pbl/v3/conversation', () => ({
  LearningConversation: ({ overview }: { overview: ReactNode }) => overview,
}));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-loading', () => ({
  WorkbenchLoading: ({ onReturnToHero }: { onReturnToHero?: () => void }) =>
    createElement(
      'div',
      { 'data-testid': 'loading' },
      onReturnToHero && createElement('button', { onClick: onReturnToHero }, 'Return'),
    ),
}));
vi.mock('@/components/scene-renderers/pbl/v3/workbench-onboarding', () => ({
  WorkbenchOnboarding: ({ onFinish }: { onFinish: () => void }) =>
    createElement('button', { 'data-testid': 'guide', onClick: onFinish }, 'Finish guide'),
}));
import { PBLV3Workspace } from '@/components/scene-renderers/pbl/v3/workspace';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement, root: Root;
let view: LearningView;
let revision = 0;
let commands: { type: string; id: string }[];
let finishRequest: (() => void) | undefined;
let commandFailure: string | undefined;
let receipt: 'success' | 'failure' | 'pending';
let writes: number;
const returned = vi.fn();
const applicationResponse = (result: unknown) => Response.json({ result }, { status: 202 });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const guide = () => host.querySelector<HTMLButtonElement>('[data-testid="guide"]');
const loading = () => host.querySelector('[data-testid="loading"]');
const start = () =>
  [...host.querySelectorAll('button')].find(
    (button) => button.textContent === 'pblV3.overview.startLearning',
  );
async function render(initialEntry = true) {
  await act(async () =>
    root.render(
      createElement(PBLV3Workspace, {
        sceneId: 'project',
        autoOnboarding: true,
        initialEntry,
        onReturnToHero: returned,
      }),
    ),
  );
}
async function publish(environmentId = view.environmentId!) {
  await act(async () =>
    mocks.receive({
      view: structuredClone(view),
      workbench: {
        environmentId,
        revision,
        epoch: 0,
        canEdit: false,
        canManageFiles: false,
        canRun: false,
        planning: false,
        commands: [],
        terminals: [],
      },
    }),
  );
}
async function click(button: HTMLButtonElement | null | undefined) {
  expect(button).toBeTruthy();
  expect(button!.disabled).toBe(false);
  await act(async () => button!.click());
}
const envelope = () =>
  host.querySelector<HTMLButtonElement>('[data-testid="pbl-opening-envelope"]');
const tourClose = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="workspace-tour-close"]');
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
function compactOpening(id: string) {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  view.id = id;
  view.state.journey = 'four-stage';
  view.explainBoard = { whiteboard: null, lastSeq: null };
}
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  mocks.status = 'connected';
  commands = [];
  revision = 0;
  writes = 0;
  receipt = 'success';
  finishRequest = undefined;
  commandFailure = undefined;
  view = {
    id: 'study',
    revision: 0,
    activitySequence: 0,
    title: 'Project',
    onboardingCompleted: false,
    environmentId: 'environment',
    environment: { state: 'running', ready: true },
    state: {
      status: 'running',
      position: { milestoneId: 'first', milestoneIndex: 0, stageIndex: 0 },
      collected: { first: { decisions: [] } },
      milestones: [],
      decisionRevisions: {},
      lastSequence: 0,
    },
    stage: {
      kind: 'mentor_say',
      agent: 'discussion',
      say: 'Welcome',
      reads: [],
      studentActions: ['chat'],
    },
    role: 'discussion',
    actions: ['chat'],
    needsOpening: true,
    busy: false,
    messages: [],
    questions: [],
    decisions: [],
    files: [],
    roleRun: null,
  } as unknown as LearningView;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.body) return studySnapshot(view);
      if (url.endsWith('/pbl-studies')) return studyReceipt(view, init);
      const command = studyCommand(url, init);
      if (url.endsWith('/onboarding')) {
        writes++;
        if (receipt === 'pending')
          await new Promise<void>((resolve) => {
            finishRequest = resolve;
          });
        if (receipt === 'failure') return response({ error: 'Receipt unavailable' }, 503);
        view.onboardingCompleted = true;
        return studyReceipt(view, init, { onboardingCompleted: true });
      }
      commands.push(command);
      if (command.type === commandFailure) return response({ error: 'Try again' }, 503);
      if (command.type === 'prepare') {
        await new Promise<void>((resolve) => {
          finishRequest = resolve;
        });
        view.environment = { state: 'running', ready: true };
        view.revision++;
      }
      if (command.type === 'begin') {
        view.needsOpening = false;
        view.busy = true;
        view.roleRun = { status: 'running', failure: null, canRetry: false };
        view.revision++;
      }
      return studyReceipt(view, init);
    }),
  );
});
afterEach(async () => {
  await act(async () => {
    finishRequest?.();
  });
  await act(async () => root.unmount());
  host.remove();
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  returned.mockClear();
  mocks.reconnect.mockClear();
});

it('offers the decision shortcut only after delivery of the current opening', async () => {
  compactOpening('first-decision');
  view.onboardingCompleted = true;
  view.needsOpening = false;
  view.busy = true;
  view.roleRun = { status: 'running', canRetry: false, failure: null };
  view.state.collected.first.openedStages = [];
  view.stage = {
    kind: 'dialogue',
    agent: 'discussion',
    collects: 'decisions',
    reads: [],
    studentActions: ['chat', 'decide', 'next'],
  };
  view.decisions = [{ id: 'order', prompt: 'Where should new tasks go?', options: [] }];
  view.actions = ['chat', 'decide'];
  await render(false);
  await publish();
  const decision = () => host.querySelector('[data-testid="pbl-companion-task"]');
  expect(decision()).toBeNull();
  view.busy = false;
  view.roleRun = { status: 'failed', canRetry: true, failure: 'unavailable' };
  await publish();
  expect(decision()).toBeNull();
  view.roleRun = { status: 'succeeded', canRetry: false, failure: null };
  view.state.collected.first.openedStages = [0];
  await publish();
  expect(decision()?.textContent).toBe('pblV3.journey.decisionForm');
});

it('keeps the compact decision and focused question draft when the tutor becomes idle', async () => {
  compactOpening('decision-during-reply');
  view.onboardingCompleted = true;
  view.needsOpening = false;
  view.state.collected.first.openedStages = [0];
  view.stage = {
    kind: 'dialogue',
    agent: 'discussion',
    collects: 'decisions',
    reads: [],
    studentActions: ['chat', 'decide', 'next'],
  };
  view.actions = ['chat', 'decide'];
  view.decisions = [{ id: 'order', prompt: 'Where should new tasks go?', options: [] }];
  view.busy = true;
  view.roleRun = { status: 'queued', canRetry: false, failure: null };
  await render(false);
  await publish();
  const face = host.querySelector<HTMLElement>('[data-testid="pbl-companion"]')!;
  const decision = () =>
    face.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-task"]');
  const input = face.querySelector<HTMLTextAreaElement>(
    '[data-testid="pbl-avatar-composer"] textarea',
  )!;
  const task = decision()!;
  const live = face.querySelector('[role="status"]')!;
  const ribbon = face.querySelector('.pbl-compact-ribbon')!;
  const avatar = face.querySelector('[data-testid="pbl-companion-avatar"]')!;
  expect(ribbon.contains(task)).toBe(true);
  expect(ribbon.contains(input)).toBe(false);
  expect(document.getElementById(avatar.getAttribute('aria-describedby')!)).toBe(live);
  expect(live.textContent).toBe('pblV3.compactActivity.preparing');
  expect(task.textContent).toBe('pblV3.journey.decisionForm');
  expect(task.closest('[hidden], [inert]')).toBeNull();

  const draft = 'Can I try both orders?';
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      draft,
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  view.busy = false;
  view.roleRun = { status: 'succeeded', canRetry: false, failure: null };
  await publish();
  expect(live.textContent).toBe('');
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe(draft);
  expect(decision()).toBe(task);
  expect(ribbon.contains(task)).toBe(true);
  expect(task.closest('[hidden], [inert]')).toBeNull();
  expect(commands).toEqual([]);
});

it('keeps a typed draft unsent until speech processing finishes', async () => {
  view.id = 'speech-study';
  view.onboardingCompleted = true;
  view.needsOpening = false;
  let processing = true;
  const useRecorder = audio.useAudioRecorder;
  const recorder = vi.spyOn(audio, 'useAudioRecorder').mockImplementation((options) => ({
    ...useRecorder(options),
    isProcessing: processing,
  }));
  await render(false);
  await publish();
  const form = host.querySelector<HTMLFormElement>('[data-pbl-tour="composer"]')!;
  const input = form.querySelector('textarea')!;
  const send = form.querySelector<HTMLButtonElement>('[aria-label="pblV3.send"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'Typed',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(send.disabled).toBe(true);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    form.requestSubmit();
  });
  expect(commands).toEqual([]);
  await act(async () => {
    recorder.mock.lastCall![0]!.onTranscription!('and spoken');
    processing = false;
  });
  await publish();
  expect(input.value).toBe('Typed and spoken');
  await click(send);
  expect(commands).toEqual([expect.objectContaining({ type: 'chat', text: 'Typed and spoken' })]);
});

it.each([false, true])(
  'waits for explicit Start learning with guide completed=%s',
  async (completed) => {
    view.onboardingCompleted = completed;
    await render();
    await publish();
    expect(commands).toEqual([]);
    if (!completed) {
      expect(start()!.disabled).toBe(true);
      expect(host.querySelector('#pbl-start-blocked-project')!.textContent).toContain('guide');
      await click(guide());
    }
    await publish();
    expect(commands).toEqual([]);
    await click(start());
    expect(commands.map((command) => command.type)).toEqual(['begin']);
    expect(start()).toBeUndefined();
  },
);

it.each(['unsaved', 'retrying'] as const)(
  'explains %s and sends no opening until recovery',
  async (reason) => {
    view.onboardingCompleted = true;
    await render();
    await publish();
    if (reason === 'unsaved') await act(async () => mocks.dirty(true));
    else {
      mocks.status = 'retrying';
      await render();
    }
    expect(start()!.disabled).toBe(true);
    expect(start()!.getAttribute('aria-describedby')).toBe('pbl-start-blocked-project');
    expect(host.querySelector('#pbl-start-blocked-project')!.textContent).toContain(reason);
    expect(host.querySelector('#pbl-start-blocked-project')!.hasAttribute('role')).toBe(false);
    if (reason === 'retrying')
      expect(
        [...host.querySelectorAll('[role="status"]')].filter((status) =>
          status.textContent?.includes('pblV3.reconnectingUpdates'),
        ),
      ).toHaveLength(1);
    expect(commands).toEqual([]);
    await act(async () => mocks.dirty(false));
    mocks.status = 'connected';
    await render();
    await click(start());
    expect(commands.map((command) => command.type)).toEqual(['begin']);
  },
);

it('retries a failed first start only on explicit input', async () => {
  view.onboardingCompleted = true;
  commandFailure = 'begin';
  await render();
  await publish();
  start()!.focus();
  await click(start());
  await publish();
  expect(commands.map((command) => command.type)).toEqual(['begin']);
  expect(start()!.disabled).toBe(false);
  expect(document.activeElement).toBe(start());
  commandFailure = undefined;
  await click(start());
  expect(commands.map((command) => command.type)).toEqual(['begin', 'begin']);
  expect(start()).toBeUndefined();
});

it('keeps a blocked four-stage overview and its reason accessible in all three assistant layouts', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  view.state.journey = 'four-stage';
  view.onboardingCompleted = true;
  view.explainBoard = { whiteboard: null, lastSeq: null };
  await render();
  await publish();
  const overview = () => host.querySelector('#pbl-project-overview');
  expect(overview()).toBeNull();
  expect(host.querySelector('[data-testid="pbl-assistant"]')).toBeNull();
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-opening-envelope"]'));
  const initial = overview();
  expect(initial).not.toBeNull();
  await act(async () => mocks.dirty(true));
  expect(overview()).toBe(initial);
  function checkDisabled(reason: string) {
    const button = start()!;
    expect(button.disabled).toBe(true);
    const description = document.getElementById(button.getAttribute('aria-describedby')!);
    expect(description?.textContent).toBe('pblV3.overview.startBlocked.' + reason);
    expect(description?.classList.contains('sr-only')).toBe(false);
    button.click();
    expect(commands).toEqual([]);
  }
  checkDisabled('unsaved');
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]'));
  expect(host.querySelector('[data-testid="pbl-opening-letter"]')).toBeNull();
  checkDisabled('unsaved');
  mocks.status = 'retrying';
  await render();
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-assistant-dock"]'));
  checkDisabled('retrying');
  await act(async () => mocks.dirty(false));
  mocks.status = 'connected';
  await render();
  expect(start()?.hasAttribute('aria-describedby')).toBe(false);
  await click(start());
  expect(commands.map(({ type }) => type)).toEqual(['begin']);
  expect(host.querySelector('[data-testid="pbl-assistant"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="pbl-opening-letter"]')).toBeNull();
});

it('hands the dimmed guide directly to the sealed letter, even while the receipt is pending', async () => {
  compactOpening('guided-letter');
  receipt = 'pending';
  await render(false);
  await publish('old-environment');
  await advance(1100);
  expect(tourClose()).toBeNull();
  expect(envelope()).toBeNull();
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]'));
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-assistant-close"]'));
  expect(host.querySelector('[data-testid="pbl-opening-paper"]')).toBeNull();
  await publish();
  expect(tourClose()).not.toBeNull();
  await advance(1000);
  expect(envelope()).toBeNull();
  await click(tourClose());
  await advance(210);
  expect(tourClose()).not.toBeNull();
  expect(document.querySelector('.ws-tour-leaving .pbl-letter-curtain')).not.toBeNull();
  expect(envelope()).toBeNull();
  await advance(20);
  expect(tourClose()).toBeNull();
  expect(envelope()?.hasAttribute('data-fly')).toBe(true);
  expect(view.onboardingCompleted).toBe(false);
  expect(commands).toEqual([]);
});

it('waits for the current visible workbench and defers the first flight behind a dialog', async () => {
  compactOpening('visible-letter');
  view.onboardingCompleted = true;
  let visibility = 'hidden';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(
    () => visibility as DocumentVisibilityState,
  );
  await render(false);
  await publish('old-environment');
  expect(envelope()).toBeNull();
  await publish();
  await advance(1500);
  expect(envelope()).toBeNull();
  const dialog = document.createElement('div');
  dialog.setAttribute('aria-modal', 'true');
  try {
    await act(async () => {
      document.body.append(dialog);
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(envelope()).toBeNull();
  } finally {
    await act(async () => dialog.remove());
  }
  expect(envelope()?.hasAttribute('data-fly')).toBe(true);
  const landed = new Event('animationend', { bubbles: true });
  Object.defineProperty(landed, 'animationName', { value: 'pbl-opening-deliver' });
  await act(async () => envelope()!.querySelector('.pbl-opening-arrival')!.dispatchEvent(landed));
  const delivered = envelope();
  const spotlight = delivered!.closest('[data-pbl-letter-spotlight]')!;
  await act(async () => spotlight.setAttribute('aria-modal', 'true'));
  expect(envelope()).toBe(delivered);
  await act(async () => document.body.append(dialog));
  expect(envelope()).toBeNull();
  await act(async () => dialog.remove());
  expect(envelope()?.hasAttribute('data-fly')).toBe(false);
  const restored = envelope();
  mocks.status = 'retrying';
  await render(false);
  expect(envelope()).toBe(restored);
  mocks.status = 'connected';
  await publish();
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  expect(envelope()).toBeNull();
  await click(tourClose());
  await advance(500);
  expect(envelope()).not.toBeNull();
  expect(envelope()?.hasAttribute('data-fly')).toBe(false);
  await act(async () => root.unmount());
  root = createRoot(host);
  await render(false);
  await publish();
  expect(envelope()?.hasAttribute('data-fly')).toBe(true);
});

it('delivers when a first guide is deferred by restored work, then keeps the opened material across a disconnect', async () => {
  compactOpening('draft-letter');
  window.sessionStorage.setItem(
    'maic:pbl-draft:v1:draft-letter:ui',
    JSON.stringify({
      text: 'Saved question',
      quizAnswers: { key: '', values: [] },
      showWorkspace: true,
      showAssistant: true,
    }),
  );
  await render(false);
  await publish();
  expect(tourClose()).toBeNull();
  await click(envelope());
  const paper = host.querySelector('[data-testid="pbl-opening-paper"]');
  expect(paper).not.toBeNull();
  mocks.status = 'retrying';
  view.environment = { state: 'destroyed', ready: false };
  await publish();
  expect(host.querySelector('[data-testid="pbl-opening-paper"]')).toBe(paper);
  expect(start()?.disabled).toBe(true);
  mocks.status = 'connected';
  view.environment = { state: 'running', ready: true };
  await publish();
  expect(host.querySelector('[data-testid="pbl-opening-paper"]')).toBe(paper);
  expect(start()?.disabled).toBe(false);
  expect(commands).toEqual([]);
});

it.each([false, true])(
  'introduces the work only after its frame is visible (returning learner: %s)',
  async (returning) => {
    compactOpening('letter-after-preview');
    view.onboardingCompleted = returning;
    view.application = { title: 'Todo list', description: 'Add and delete tasks' };
    const fetch = globalThis.fetch;
    let launch!: (response: Response) => void;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.includes('/application/')
        ? new Promise<Response>((resolve) => {
            launch = resolve;
          })
        : fetch(url, init),
    );
    await render(false);
    await publish();
    const overlay = () => host.querySelector('[data-testid="pbl-application-launching"]');
    const replay = () => host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]')!;
    const expectWaiting = () => {
      expect(overlay()).not.toBeNull();
      expect(replay().disabled).toBe(true);
      expect(tourClose()).toBeNull();
      expect(envelope()).toBeNull();
    };
    await advance(1500);
    expectWaiting();
    await act(async () =>
      launch(
        applicationResponse({
          state: 'running',
          runId: 'intro-app',
          preview: {
            url: 'https://preview.example/__openmaic_preview',
            expiresAt: Date.now() + 120_000,
          },
        }),
      ),
    );
    const frame = host.querySelector('iframe')!;
    await act(async () => {
      frame.dispatchEvent(new Event('load'));
    });
    expectWaiting();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://preview.example',
          data: { type: 'openmaic-preview-ready' },
        }),
      );
    });
    expect(overlay()).toBeNull();
    if (!returning) {
      expect(tourClose()).not.toBeNull();
      expect(envelope()).toBeNull();
      await click(tourClose());
      await advance(230);
    }
    expect(envelope()?.hasAttribute('data-fly')).toBe(true);
    await click(replay());
    expect(tourClose()).not.toBeNull();
    expect(envelope()).toBeNull();
    expect(commands).toEqual([]);
  },
);

it('keeps return, retry and manual replay reachable if the first frame never becomes ready', async () => {
  compactOpening('guide-preview-timeout');
  view.application = { title: 'Todo list', description: 'Add and delete tasks' };
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url.includes('/application/')
      ? Promise.resolve(
          applicationResponse({
            state: 'running',
            runId: 'intro-app',
            preview: {
              url: 'https://preview.example/__openmaic_preview',
              expiresAt: Date.now() + 120_000,
            },
          }),
        )
      : fetch(url, init),
  );
  await render(false);
  await publish();
  await advance(60_001);
  expect(host.querySelector('[data-testid="pbl-application-launching"]')).toBeNull();
  const paper = host.querySelector('[data-testid="pbl-opening-paper"]');
  expect(paper).not.toBeNull();
  expect(paper?.contains(start()!)).toBe(true);
  expect(start()?.disabled).toBe(false);
  expect(envelope()).toBeNull();
  expect(tourClose()).toBeNull();
  expect(
    [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'pblV3.application.reopen',
    )?.disabled,
  ).toBe(false);
  const frame = host.querySelector('iframe')!;
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: 'https://preview.example',
        data: { type: 'openmaic-preview-ready' },
      }),
    );
  });
  expect(tourClose()).toBeNull();
  expect(host.querySelector('[data-testid="pbl-opening-paper"]')).toBe(paper);
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  await click(tourClose());
  await advance(230);
  await click(
    host.querySelector<HTMLButtonElement>('[aria-label="pbl.v2.workspace.returnToHero"]'),
  );
  expect(returned).toHaveBeenCalledOnce();
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]'));
  expect(host.querySelector('[data-testid="pbl-assistant"]')?.contains(start()!)).toBe(true);
  await click(start());
  expect(commands.map(({ type }) => type)).toEqual(['begin']);
});

it('releases the initial launch overlay so a failed standalone application can be retried', async () => {
  compactOpening('letter-preview-recovery');
  view.onboardingCompleted = false;
  view.application = {
    title: 'Todo list',
    standaloneFrontend: true,
  } as LearningView['application'];
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url.includes('/application/')
      ? Promise.resolve(applicationResponse({ state: 'failed' }))
      : fetch(url, init),
  );
  await render(false);
  await publish();
  expect(host.querySelector('[data-testid="pbl-application-launching"]')).toBeNull();
  expect(
    [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'pblV3.application.reopen',
    )?.disabled,
  ).toBe(false);
  expect(envelope()).toBeNull();
  expect(tourClose()).toBeNull();
  const paper = host.querySelector('[data-testid="pbl-opening-paper"]');
  expect(paper?.contains(start()!)).toBe(true);
  await click(start());
  expect(commands.map(({ type }) => type)).toEqual(['begin']);
});

it('returns the overview on activation and restores the opened card if Start subsequently fails', async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  view.state.journey = 'four-stage';
  view.onboardingCompleted = true;
  view.explainBoard = { whiteboard: null, lastSeq: null };
  await render();
  await publish();
  const phase = () =>
    host.querySelector<HTMLElement>('[data-testid="pbl-opening-letter"]')?.dataset.phase;
  const avatar = () =>
    host.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]');
  expect(phase()).toBe('sealed');
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-opening-envelope"]'));
  expect(phase()).toBe('open');
  expect(commands).toEqual([]);
  const fetch = globalThis.fetch;
  let releaseStart!: () => void;
  let hold = true;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (hold && init?.body && url.endsWith('/begin')) {
      hold = false;
      await new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
    }
    return fetch(url, init);
  });
  commandFailure = 'begin';
  await click(start());
  expect(phase()).toBe('returning');
  expect(releaseStart).toBeTypeOf('function');
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(phase()).toBeUndefined();
  expect(envelope()).toBeNull();
  await act(async () => releaseStart());
  await publish();
  expect(phase()).toBe('open');
  expect(start()?.disabled).toBe(false);
  commandFailure = undefined;
  await click(start());
  expect(phase()).toBe('returning');
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(phase()).toBeUndefined();
  expect(avatar()?.getAttribute('aria-expanded')).toBe('false');
  await publish();
  await click(avatar());
  expect(phase()).toBeUndefined();
  expect(host.querySelector('[data-testid="pbl-assistant"] #pbl-project-overview')).not.toBeNull();
  expect(start()).toBeUndefined();
  await click(host.querySelector<HTMLButtonElement>('[data-testid="pbl-assistant-close"]'));
  expect(phase()).toBeUndefined();
  expect(commands.map(({ type }) => type)).toEqual(['begin', 'begin']);
});

it('starts the requested opening while a process-served preview is still starting', async () => {
  vi.useFakeTimers();
  view.state.journey = 'four-stage';
  view.onboardingCompleted = true;
  view.application = { title: 'Todo list', description: 'Add and delete tasks' };
  const fetch = globalThis.fetch;
  let resolvePreview!: (response: Response) => void;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/application/'))
      return new Promise<Response>((resolve) => {
        resolvePreview = resolve;
      });
    return fetch(url, init);
  });
  await render(false);
  await publish();
  expect(resolvePreview).toBeTypeOf('function');
  await click(start());
  expect(commands.map((command) => command.type)).toEqual(['begin']);
  expect(start()).toBeUndefined();
  await act(async () => {
    resolvePreview(
      applicationResponse({
        state: 'running',
        runId: 'intro-app',
        preview: { url: 'https://preview.example/initial', expiresAt: Date.now() + 120_000 },
      }),
    );
  });
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(commands.map((c) => c.type)).toEqual(['begin']);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(start()).toBeUndefined();
});

it.each(['released', 'left project', 'progress changed'] as const)(
  'retries an explicitly busy opening with the original ID only while still in the same project state: %s',
  async (outcome) => {
    vi.useFakeTimers();
    view.state.journey = 'four-stage';
    view.onboardingCompleted = true;
    const fetch = globalThis.fetch;
    const attempts: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body?.toString();
      if (body && url.endsWith('/begin')) {
        attempts.push(JSON.stringify(studyCommand(url, init!)));
        if (attempts.length === 1) {
          const reason = outcome === 'progress changed' ? 'PROGRESS_CHANGED' : 'STUDY_BUSY';
          return response({ error: { code: 'SANDBOX_CONFLICT', reason } }, 409);
        }
      }
      return fetch(url, init);
    });
    await render(false);
    await publish();
    await click(start());
    expect(attempts).toHaveLength(1);
    expect(!!host.querySelector('[role="alert"]')).toBe(outcome === 'progress changed');
    if (outcome === 'left project') await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(attempts).toEqual(outcome === 'released' ? [attempts[0], attempts[0]] : [attempts[0]]);
    expect(commands.map((command) => command.type)).toEqual(
      outcome === 'released' ? ['begin'] : [],
    );
    expect(!!host.querySelector('[role="alert"]')).toBe(outcome === 'progress changed');
  },
);

it.each(['queued', 'existing', 'later'] as const)(
  'resumes %s entry without first-start gating',
  async (entry) => {
    view.onboardingCompleted = true;
    if (entry === 'queued') {
      view.busy = true;
      view.roleRun = { status: 'queued', failure: null, canRetry: false };
    } else if (entry === 'existing')
      view.messages = [{ role: 'assistant', text: 'Existing opening' }];
    else view.state.position.stageIndex = 1;
    await render(false);
    await publish();
    expect(start()).toBeUndefined();
    expect(commands.map((command) => command.type)).toEqual(entry === 'queued' ? [] : ['begin']);
  },
);

it.each(['stage', 'reset', 'discard', 'completed'] as const)(
  'offers replay without auto-entry after %s progress',
  async (progress) => {
    view.needsOpening = false;
    if (progress === 'stage') view.state.position.stageIndex = 1;
    if (progress === 'reset') view.recovery = { progressReset: true, checkpointRevision: 0 };
    if (progress === 'discard')
      view.archiveDiscard = {
        at: new Date(0).toISOString(),
        environmentId: 'old-environment',
        checkpointRevision: 0,
        checkpointAt: null,
        reason: 'unavailable',
      };
    if (progress === 'completed') view.state.status = 'completed';
    await render(false);
    await publish();
    expect(guide()).toBeNull();
    await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
    expect(guide()).not.toBeNull();
    await click(guide());
    expect(guide()).toBeNull();
    expect(commands).toEqual([]);
  },
);

it.each(['failure', 'pending', 'success'] as const)(
  'closes locally before an optional %s seen receipt',
  async (outcome) => {
    receipt = outcome;
    await render();
    await publish();
    await click(guide());
    expect(guide()).toBeNull();
    expect(writes).toBe(1);
    await publish();
    expect(guide()).toBeNull();
    await act(async () => {
      finishRequest?.();
    });
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    await publish();
    expect(!!guide()).toBe(outcome === 'failure');
    expect(commands).toEqual([]);
  },
);

it.each([false, undefined])(
  'ignores legacy completion when server completion is %s',
  async (completed) => {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, 'seen');
    view.onboardingCompleted = completed;
    await render();
    await publish();
    expect(guide()).not.toBeNull();
    await click(guide());
    expect(writes).toBe(1);
  },
);

it('never reads or writes denied legacy preferences', async () => {
  const get = Storage.prototype.getItem,
    set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key === ONBOARDING_STORAGE_KEY) throw Error('Denied');
    return get.call(this, key);
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === ONBOARDING_STORAGE_KEY) throw Error('Denied');
    return set.call(this, key, value);
  });
  await render();
  await publish();
  await click(guide());
  expect(guide()).toBeNull();
  expect(writes).toBe(1);
});

it('does not write another receipt when an acknowledged guide is replayed', async () => {
  view.onboardingCompleted = true;
  await render();
  await publish();
  expect(guide()).toBeNull();
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  await click(guide());
  expect(writes).toBe(0);
  expect(commands).toEqual([]);
});

it.each(['failed', 'missing', 'cancelled'] as const)(
  'yields to a %s run and resumes after recovery',
  async (status) => {
    await render();
    await publish();
    expect(guide()).not.toBeNull();
    view.roleRun = { status, failure: null, canRetry: true };
    view.revision++;
    revision = view.revision;
    await publish();
    expect(guide()).toBeNull();
    view.roleRun = { status: 'succeeded', failure: null, canRetry: false };
    view.revision++;
    revision = view.revision;
    await publish();
    expect(guide()).not.toBeNull();
  },
);

it('requires a matching snapshot to enter but holds an open guide through metadata gaps', async () => {
  view.revision = 1;
  await render();
  await publish();
  expect(guide()).toBeNull();
  expect(loading()).not.toBeNull();
  revision = 1;
  await publish();
  expect(guide()).not.toBeNull();
  view.revision++;
  await publish();
  expect(guide()).not.toBeNull();
  mocks.status = 'retrying';
  await render();
  expect(guide()).not.toBeNull();
  mocks.status = 'unavailable';
  await render();
  expect(guide()).toBeNull();
  expect(loading()).toBeNull();
});

it('opens once per entry under StrictMode and permits retry after a failed open', async () => {
  const enter = () =>
    act(async () =>
      root.render(
        createElement(StrictMode, null, createElement(PBLV3Workspace, { sceneId: 'project' })),
      ),
    );
  const opens = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url, init]) => init?.body && String(url).endsWith('/pbl-studies'));
  vi.mocked(fetch).mockRejectedValueOnce(new Error('Open failed'));
  await enter();
  expect(opens()).toHaveLength(1);
  await click(host.querySelector<HTMLButtonElement>('[aria-label="pblV3.refresh"]'));
  expect(opens()).toHaveLength(2);
  expect(host.querySelector('h2')?.textContent).toBe(view.title);

  await act(async () => root.render(null));
  await enter();
  expect(opens()).toHaveLength(3);
  expect(host.querySelector('h2')?.textContent).toBe(view.title);
});

it.each([false, true])(
  'prepares once and keeps the snapshot barrier only on initial entry=%s',
  async (initial) => {
    view.environment = { state: 'creating', ready: false };
    await render(initial);
    expect(commands.map((command) => command.type)).toEqual(['prepare']);
    expect(host.querySelector('header [data-action="prepare"]')?.getAttribute('aria-busy')).toBe(
      'true',
    );
    expect(host.querySelector('[data-status-action="environment"]')).toBeNull();
    expect(!!loading()).toBe(initial);
    await publish();
    expect(commands).toHaveLength(1);
    await act(async () => {
      finishRequest!();
    });
    expect(!!loading()).toBe(initial);
    expect(guide()).toBeNull();
    revision = view.revision;
    await publish();
    expect(loading()).toBeNull();
    expect(guide()).not.toBeNull();
    await click(guide());
    await click(start());
    expect(commands.map((command) => command.type)).toEqual(['prepare', 'begin']);
  },
);

it.each(['busy', 'completed', 'failed', 'retrying'] as const)(
  'releases the entry barrier for %s views',
  async (state) => {
    view.environment = { state: 'creating', ready: false };
    if (state === 'busy') view.busy = true;
    if (state === 'completed') view.state.status = 'completed';
    if (state === 'failed') commandFailure = 'prepare';
    if (state === 'retrying') mocks.status = 'retrying';
    await render();
    await publish();
    expect(loading()).toBeNull();
    expect(guide()).toBeNull();
    expect(commands.map((command) => command.type)).toEqual(
      ['busy', 'completed'].includes(state) ? [] : ['prepare'],
    );
    if (state === 'failed')
      expect(
        host.querySelector<HTMLButtonElement>('[data-status-action="environment"]')!.disabled,
      ).toBe(false);
  },
);

it('keeps refresh usable during stream reconnection without holding an entry barrier', async () => {
  vi.useFakeTimers();
  mocks.status = 'retrying';
  await render();
  await publish();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(loading()).toBeNull();
  expect(guide()).toBeNull();
  await click(host.querySelector<HTMLButtonElement>('[aria-label="pblV3.refresh"]'));
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  expect(commands).toEqual([]);
  expect(guide()).toBeNull();
});

it('keeps simultaneous archive and recovery notices in the toolbar with one-click guarded retry', async () => {
  view.onboardingCompleted = true;
  view.needsOpening = false;
  view.lifecycleError = 'checkpoint failed';
  view.checkpointFailure = {
    environmentId: 'environment',
    reason: 'storage-quota',
    stage: 'archive',
    retryable: true,
    firstIdleFailureAt: null,
    dirtyAt: null,
  };
  view.archiveDiscard = {
    environmentId: 'environment',
    reason: 'storage-quota',
    at: '2026-01-01T10:00:00Z',
    checkpointRevision: 0,
    checkpointAt: null,
  };
  view.recovery = { progressReset: true, checkpointRevision: 0 };
  await render(false);
  await publish();
  const status = host.querySelector('header [data-testid="pbl-workspace-status"]')!;
  const retry = () => status.querySelector<HTMLButtonElement>('[data-status-action="checkpoint"]')!;
  const disclosure = status.querySelector('details')!;
  expect(disclosure.open).toBe(false);
  const alert = status.querySelector('[role="alert"]')!.textContent;
  for (const detail of [
    'statusDetails.checkpointFailed',
    'statusDetails.checkpointRisk',
    'checkpointReasons.storage-quota',
    'checkpointSkipped',
    'noDurableCheckpoint',
    'restoredProgress',
  ]) {
    expect(alert).toContain(`pblV3.${detail}`);
    expect(disclosure.textContent).toContain(`pblV3.${detail}`);
  }
  expect([...host.querySelectorAll('[role="alert"]')].every((node) => status.contains(node))).toBe(
    true,
  );
  await act(async () => disclosure.querySelector('summary')!.click());
  expect(disclosure.open).toBe(true);
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(disclosure.open).toBe(false);
  expect(document.activeElement).toBe(disclosure.querySelector('summary'));
  expect(commands).toEqual([]);
  view.busy = true;
  await publish();
  expect(retry().disabled).toBe(true);
  view.busy = false;
  view.evaluation = { id: 'evaluation', state: 'running', stdout: '', stderr: '' };
  await publish();
  expect(retry().disabled).toBe(true);
  view.evaluation = null;
  await publish();
  await click(retry());
  expect(commands.map((command) => command.type)).toEqual(['checkpoint']);
});

it('keeps the environment explanation available for read-only completed files with no restore action', async () => {
  view.state.status = 'completed';
  view.completedFilesAvailable = true;
  view.environment = null;
  await render(false);
  await publish();
  const status = host.querySelector('header [data-testid="pbl-workspace-status"]')!;
  expect(status.querySelector('details')!.textContent).toContain('pblV3.environmentNotice');
  expect(status.querySelector('[data-status-action]')).toBeNull();
  expect(commands).toEqual([]);
});

it.each(['return', 'complete'] as const)(
  'keeps a slow prepare covered until %s without resending it',
  async (outcome) => {
    vi.useFakeTimers();
    view.environment = { state: 'creating', ready: false };
    await render();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    expect(loading()).not.toBeNull();
    expect(commands.map((command) => command.type)).toEqual(['prepare']);
    if (outcome === 'return') {
      await click(
        [...host.querySelectorAll('button')].find((button) => button.textContent === 'Return'),
      );
      expect(returned).toHaveBeenCalledOnce();
    } else {
      await act(async () => {
        finishRequest!();
      });
      revision = view.revision;
      await publish();
      expect(loading()).toBeNull();
      expect(guide()).not.toBeNull();
    }
    expect(commands.map((command) => command.type)).toEqual(['prepare']);
  },
);

it('preserves a restored draft through manual replay without sending commands', async () => {
  view.needsOpening = false;
  window.sessionStorage.setItem(
    'maic:pbl-draft:v1:study:ui',
    JSON.stringify({
      text: 'Keep this draft',
      quizAnswers: { key: '', values: [] },
      decisionDrafts: {},
      showWorkspace: true,
      showAssistant: true,
    }),
  );
  await render(false);
  await publish();
  expect(guide()).toBeNull();
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  await click(guide());
  expect(host.querySelector('textarea')!.value).toBe('Keep this draft');
  expect(commands).toEqual([]);
});

it('keeps returning input usable and defers the guide after focus during restoration', async () => {
  view.needsOpening = false;
  view.environment = { state: 'creating', ready: false };
  await render(false);
  const textarea = host.querySelector('textarea')!;
  await act(async () => textarea.focus());
  await act(async () => {
    finishRequest!();
  });
  revision = view.revision;
  await publish();
  expect(loading()).toBeNull();
  expect(guide()).toBeNull();
  expect(document.activeElement).toBe(textarea);
  expect(textarea.disabled).toBe(false);
  await click(
    host.querySelector<HTMLButtonElement>('[aria-label="pbl.v2.workspace.returnToHero"]'),
  );
  expect(returned).toHaveBeenCalledOnce();
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  expect(guide()).not.toBeNull();
  expect(commands.map((command) => command.type)).toEqual(['prepare']);
});

it('replays completed files without restoring compute and yields to terminal stream failure', async () => {
  view.needsOpening = false;
  view.state.status = 'completed';
  view.completedFilesAvailable = true;
  view.environment = { state: 'destroyed', ready: false };
  await render(false);
  await publish();
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  mocks.status = 'retrying';
  await render(false);
  expect(guide()).not.toBeNull();
  mocks.status = 'unavailable';
  await render(false);
  expect(guide()).toBeNull();
  expect(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]')!.disabled).toBe(true);
  expect(loading()).toBeNull();
  expect(commands).toEqual([]);
});

it('requires the current environment before offering the guide', async () => {
  await render();
  await publish('stale-environment');
  expect(guide()).toBeNull();
  await publish();
  expect(guide()).not.toBeNull();
});

it('marks only acknowledged quiz answers submitted and enables changed answers', async () => {
  view.needsOpening = false;
  view.onboardingCompleted = true;
  view.stage = { kind: 'check', checker: 'quiz' } as LearningView['stage'];
  view.state.position.stageIndex = 5;
  view.questions = [{ q: 'Choose a direction', options: ['First', 'Second'] }];
  view.actions = ['quiz'];
  await render(false);
  await publish();
  const radios = host.querySelectorAll<HTMLInputElement>('input[type="radio"]');
  const button = (key: string) =>
    [...host.querySelectorAll('button')].find((element) => element.textContent === `pblV3.${key}`);
  await act(async () => radios[0]!.click());
  await click(host.querySelector<HTMLButtonElement>('[data-pbl-tour="replay"]'));
  await click(guide());
  expect(radios[0]!.checked).toBe(true);
  expect(commands).toEqual([]);
  await click(button('submitQuiz'));
  expect(button('submitted')).toBeUndefined();
  view.state.collected.first!.quiz = {
    id: 'receipt',
    attempt: 1,
    passed: true,
    score: 1,
    total: 1,
    wrong: [],
    answers: [0],
  };
  view.actions = ['quiz', 'next'];
  view.revision++;
  revision = view.revision;
  await publish();
  expect(button('submitted')!.disabled).toBe(true);
  await act(async () => radios[1]!.click());
  expect(button('resubmit')!.disabled).toBe(false);
  await act(async () => radios[0]!.click());
  expect(button('submitted')!.disabled).toBe(true);
  expect(commands.map((command) => command.type)).toEqual(['quiz']);
});

it('shows a four-stage overview only after preparation and the first-time guide finish', async () => {
  view.id = 'four-stage-first-onboarding';
  view.state.journey = 'four-stage';
  view.environment = { state: 'creating', ready: false };
  await render();
  expect(start()).toBeUndefined();
  await publish();
  await act(async () => finishRequest!());
  revision = view.revision;
  await publish();
  expect(guide()).not.toBeNull();
  expect(start()).toBeUndefined();
  await click(guide());
  expect(start()?.disabled).toBe(false);
});

it.each(['preview retry', 'external recovery'])(
  'restores a failed empty preview via %s and starts the tour only after the work appears',
  async (source) => {
    compactOpening('failed-preparation-preview');
    view.environment = { state: 'creating', ready: false };
    view.application = { title: 'Todo list', description: 'Add and delete tasks' };
    commandFailure = 'prepare';
    const fetch = globalThis.fetch;
    let appRequests = 0;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (!url.includes('/application/')) return fetch(url, init);
      appRequests++;
      return Promise.resolve(
        applicationResponse({
          state: 'running',
          runId: 'restored-app',
          preview: {
            url: 'https://preview.example/__openmaic_preview',
            expiresAt: Date.now() + 120_000,
          },
        }),
      );
    });
    await render();
    await publish();
    const preview = host.querySelector<HTMLElement>('[data-testid="pbl-application-panel"]')!;
    const retry = () =>
      [...preview.querySelectorAll('button')].find(
        (button) => button.textContent === 'pblV3.prepare',
      );
    expect(loading()).toBeNull();
    expect(host.querySelector('[data-testid="pbl-application-launching"]')).toBeNull();
    expect(preview.textContent).toContain('pblV3.statusDetails.environmentUnavailable');
    expect(preview.textContent).toContain(sandboxErrorMessage({}));
    expect(preview.textContent).not.toContain('pblV3.application.wait');
    expect(preview.querySelector('.animate-spin')).toBeNull();
    expect(tourClose()).toBeNull();
    expect(appRequests).toBe(0);
    commandFailure = undefined;
    if (source === 'preview retry') {
      await click(retry());
      expect(commands.map(({ type }) => type)).toEqual(['prepare', 'prepare']);
      expect(commands[1].id).toBe(commands[0].id);
      expect(retry()).toBeUndefined();
      await act(async () => finishRequest!());
    } else {
      view.environment = { state: 'running', ready: true };
      view.revision++;
      expect(commands.map(({ type }) => type)).toEqual(['prepare']);
    }
    revision = view.revision;
    await publish();
    expect(appRequests).toBeGreaterThan(0);
    const frame = host.querySelector('iframe')!;
    expect(frame).not.toBeNull();
    expect(tourClose()).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://preview.example',
          data: { type: 'openmaic-preview-ready' },
        }),
      );
    });
    expect(tourClose()).not.toBeNull();
    expect(envelope()).toBeNull();
  },
);

it('preserves a separate refresh error when another caller restores the environment', async () => {
  compactOpening('external-recovery-refresh-error');
  view.environment = { state: 'creating', ready: false };
  commandFailure = 'prepare';
  await render(false);
  await publish();
  const fetch = globalThis.fetch;
  const refreshError = 'Could not fetch the workspace revision';
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url.startsWith('/api/v1/pbl-studies/') && init?.method === 'GET'
      ? Promise.reject(new Error(refreshError))
      : fetch(url, init),
  );
  await click(host.querySelector<HTMLButtonElement>('[aria-label="pblV3.refresh"]'));
  view.environment = { state: 'running', ready: true };
  revision = ++view.revision;
  await publish();
  const status = host.querySelector('[data-testid="pbl-workspace-status"]')!;
  expect(status.textContent).toContain(refreshError);
  expect(status.textContent).not.toContain('pblV3.statusDetails.environmentUnavailable');
});

it('keeps environment recovery visible before showing a returning learner the four-stage overview', async () => {
  view.id = 'four-stage-restored-onboarding';
  view.state.journey = 'four-stage';
  view.environment = { state: 'creating', ready: false };
  view.onboardingCompleted = true;
  commandFailure = 'prepare';
  await render(false);
  await publish();
  expect(start()).toBeUndefined();
  const recover = host.querySelector<HTMLButtonElement>('[data-status-action="environment"]')!;
  expect(recover.disabled).toBe(false);
  const status = host.querySelector('[data-testid="pbl-workspace-status"]')!;
  const disclosure = status.querySelector('details')!;
  expect(disclosure.textContent).toContain('pblV3.statusDetails.environmentUnavailable');
  expect(disclosure.querySelector('.pbl-notice-summary')).toBeNull();
  expect(disclosure.textContent).not.toContain('pblV3.statusDetails.operationFailed');
  expect(disclosure.textContent).not.toContain('pblV3.environmentNotice');
  expect(status.querySelector('[role="alert"]')!.textContent).toContain(sandboxErrorMessage({}));
  commandFailure = undefined;
  await click(recover);
  expect(commands.map((command) => command.type)).toEqual(['prepare', 'prepare']);
  expect(commands[1].id).toBe(commands[0].id);
  await act(async () => finishRequest!());
  revision = view.revision;
  await publish();
  expect(guide()).toBeNull();
  expect(start()?.disabled).toBe(false);
});

it('keeps an already visible overview during environment loss and waits for explicit Start after recovery', async () => {
  view.state.journey = 'four-stage';
  view.onboardingCompleted = true;
  await render();
  await publish();
  const card = host.querySelector('#pbl-project-overview');
  expect(card).not.toBeNull();
  view.environment = { state: 'destroyed', ready: false };
  await publish();
  expect(host.querySelector('#pbl-project-overview')).toBe(card);
  expect(start()?.disabled).toBe(true);
  expect(host.querySelector('#pbl-start-blocked-project')?.textContent).toBe(
    'pblV3.overview.startBlocked.environment',
  );
  view.environment = { state: 'running', ready: true };
  await publish();
  expect(start()?.disabled).toBe(false);
  expect(commands).toEqual([]);
});
