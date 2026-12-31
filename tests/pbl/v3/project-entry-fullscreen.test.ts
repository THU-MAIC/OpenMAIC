// @vitest-environment jsdom
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  read: vi.fn(),
  entrance: vi.fn(),
  finish: undefined as (() => void) | undefined,
  submissions: 0,
}));
vi.mock('@/lib/store/stage', () => ({
  useStageStore: (select: (state: unknown) => unknown) => select({ stage: { id: 'course' } }),
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: mocks.t }) }));
vi.mock('@/components/scene-renderers/pbl/project-hero', () => ({
  ProjectHero: ({
    started,
    onStart,
    onContinue,
    onReport,
  }: {
    started: boolean;
    onStart: () => void;
    onContinue: () => void;
    onReport?: () => void;
  }) =>
    createElement(
      'div',
      null,
      createElement(
        'button',
        { onClick: started ? onContinue : onStart },
        started ? 'Continue' : 'Start',
      ),
      onReport && createElement('button', { onClick: onReport }, 'Report'),
    ),
}));
vi.mock('@/components/scene-renderers/pbl/workspace-layer', () => ({
  PBLWorkspaceLayer: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/lib/pbl/v3/event-stream', async (original) => ({
  ...(await original<typeof import('@/lib/pbl/v3/event-stream')>()),
  readLearningStream: mocks.read,
}));
vi.mock('@/lib/pbl/study-client', async (original) => {
  const client = await original<typeof import('@/lib/pbl/study-client')>();
  return { ...client, studyClient: { ...client.studyClient, getPblProject: mocks.entrance } };
});
vi.mock('@/components/scene-renderers/pbl/v3/workspace', () => ({
  PBLV3Workspace: function Workspace({
    sceneId,
    previewChecksum,
  }: {
    sceneId: string;
    previewChecksum?: string;
  }) {
    useLearningStream('study', () => {});
    const [pending, setPending] = useState(false);
    return createElement(
      'button',
      {
        'data-testid': 'workspace-submit',
        'data-scene': sceneId,
        'data-preview': previewChecksum,
        disabled: pending,
        onClick: () => {
          mocks.submissions++;
          setPending(true);
          mocks.finish = () => setPending(false);
        },
      },
      pending ? 'Pending' : 'Submit',
    );
  },
}));
import { useLearningStream } from '@/components/scene-renderers/pbl/v3/use-learning-stream';
import { PBLV3Container } from '@/components/scene-renderers/pbl/v3/project-entry';
import { WorkbenchShellExtensionsProvider } from '@/lib/workbench/shell-extensions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  mocks.entrance.mockResolvedValue({ hero: {}, started: false });
  mocks.read.mockImplementation(() => new Promise(() => {}));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mocks.finish = undefined;
  mocks.submissions = 0;
});

it.each([false, true])(
  'refreshes access on in-place sign-in and sign-out (started: %s)',
  async (started) => {
    const onSelect = vi.fn();
    const onProjectStart = started ? undefined : vi.fn();
    const page = document.createElement('div');
    document.body.append(page);
    const root = createRoot(page);
    const render = (signedIn: boolean) =>
      act(async () =>
        root.render(
          createElement(
            WorkbenchShellExtensionsProvider,
            {
              value: {
                identity: { signedIn, signIn: signedIn ? undefined : { onSelect, onProjectStart } },
              },
            },
            createElement(PBLV3Container, { sceneId: 'scene' }),
          ),
        ),
      );
    try {
      const guest = { hero: {}, started, signInRequired: true };
      mocks.entrance.mockResolvedValue(guest);
      await render(false);
      await act(async () => page.querySelector('button')!.click());
      expect(onProjectStart ?? onSelect).toHaveBeenCalledOnce();
      if (onProjectStart) expect(onSelect).not.toHaveBeenCalled();
      expect(mocks.read).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="workspace-submit"]')).toBeNull();
      mocks.entrance.mockResolvedValue({ hero: {}, started });
      await render(true);
      expect(mocks.entrance).toHaveBeenCalledTimes(2);
      await act(async () => page.querySelector('button')!.click());
      expect(mocks.read).toHaveBeenCalledOnce();
      const stream = mocks.read.mock.calls[0]![1] as AbortSignal;
      await render(true);
      expect(mocks.entrance).toHaveBeenCalledTimes(2);
      expect(stream.aborted).toBe(false);

      mocks.entrance.mockResolvedValue(guest);
      await render(false);
      expect(stream.aborted).toBe(true);
      expect(document.querySelector('[data-testid="workspace-submit"]')).toBeNull();
      await act(async () => page.querySelector('button')!.click());
      expect(onProjectStart ?? onSelect).toHaveBeenCalledTimes(2);
      expect(mocks.read).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      page.remove();
    }
  },
);

it('refreshes a republished page in place only when the resolved package changes', async () => {
  const page = document.createElement('div');
  document.body.append(page);
  const root = createRoot(page);
  const show = async (
    projectChecksum: string,
    pinned = projectChecksum,
    previewChecksum?: string,
  ) => {
    mocks.entrance.mockResolvedValue({
      hero: {},
      started: false,
      projectChecksum: pinned,
      previewChecksum,
    });
    await act(async () =>
      root.render(createElement(PBLV3Container, { sceneId: 'scene', projectChecksum })),
    );
  };
  const workspace = () => document.querySelector('[data-testid="workspace-submit"]');
  try {
    await show('first');
    await show('second');
    expect(workspace()).toBeNull();
    await act(async () => page.querySelector('button')!.click());
    const before = workspace();
    expect(before).not.toBeNull();
    await show('second');
    expect(mocks.entrance).toHaveBeenCalledTimes(2);
    await show('different-scene-content', 'second');
    expect(workspace()).toBe(before);
    expect(workspace()?.getAttribute('data-preview')).toBe('second');
    await show('new-color', 'second', 'new-color');
    expect(workspace()).toBe(before);
    expect(workspace()?.getAttribute('data-preview')).toBe('new-color');
    await show('second');
    expect(workspace()).toBe(before);
    expect(workspace()?.getAttribute('data-preview')).toBe('second');
    await show('third');
    expect(workspace()).not.toBeNull();
    expect(workspace()).not.toBe(before);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    page.remove();
  }
});

it('opens the saved report from the project page and resumes its classroom only on request', async () => {
  mocks.entrance.mockResolvedValueOnce({
    hero: { title: 'Project' },
    started: true,
    reportAvailable: true,
    studyId: 'study',
  });
  const fetch = vi.fn(async () =>
    Response.json({
      studyId: 'study',
      project: { title: 'Project' },
      milestones: [],
      evidence: [],
      conversations: [],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const page = document.createElement('div');
  document.body.append(page);
  const root = createRoot(page);
  try {
    await act(async () => root.render(createElement(PBLV3Container, { sceneId: 'scene' })));
    const report = Array.from(page.querySelectorAll('button')).find(
      (button) => button.textContent === 'Report',
    )!;
    await act(async () => report.click());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/pbl-studies/study/report',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(mocks.read).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="workspace-submit"]')).toBeNull();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="pblV3.reportCopy.viewWorkbench"]')!
        .click(),
    );
    expect(
      document.querySelector('[data-testid="workspace-submit"]')?.getAttribute('data-scene'),
    ).toBe('scene');
    expect(mocks.read).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    page.remove();
  }
});

it.each([
  { initialFullscreen: false, playbackStage: true },
  { initialFullscreen: true, playbackStage: true },
  { initialFullscreen: false, playbackStage: false },
  { initialFullscreen: true, playbackStage: false },
])(
  'preserves the workspace, stream and pending submission through native fullscreen ($initialFullscreen, stage host: $playbackStage)',
  async ({ initialFullscreen, playbackStage }) => {
    const page = document.createElement('div');
    const stage = document.createElement('div');
    if (playbackStage) {
      stage.dataset.playbackStage = '';
      stage.append(page);
      document.body.append(stage);
    } else document.body.append(page, stage);
    let fullscreen: Element | null = initialFullscreen ? stage : null;
    const originalFullscreen = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fullscreen,
    });
    const root = createRoot(page);
    try {
      await act(async () => root.render(createElement(PBLV3Container, { sceneId: 'scene' })));
      await act(async () => page.querySelector('button')!.click());
      const submit = document.querySelector<HTMLButtonElement>('[data-testid="workspace-submit"]')!;
      const portalHost = submit.parentElement!;
      expect(portalHost.parentElement).toBe(
        initialFullscreen || playbackStage ? stage : document.body,
      );
      const detached = vi.spyOn(portalHost, 'remove');
      const reparented = vi.spyOn(stage, 'appendChild');
      await act(async () => submit.click());
      expect(submit.disabled).toBe(true);
      expect(mocks.read).toHaveBeenCalledTimes(1);
      const signal = mocks.read.mock.calls[0]![1] as AbortSignal;
      for (const target of [stage, null, stage, null]) {
        await act(async () => {
          fullscreen = target;
          document.dispatchEvent(new Event('fullscreenchange'));
        });
        expect(document.querySelector('[data-testid="workspace-submit"]')).toBe(submit);
        expect(portalHost.parentElement).toBe(target ?? (playbackStage ? stage : document.body));
        expect(detached).not.toHaveBeenCalled();
        if (playbackStage) expect(reparented).not.toHaveBeenCalled();
        expect(submit.disabled).toBe(true);
        expect(mocks.read).toHaveBeenCalledTimes(1);
        expect(signal.aborted).toBe(false);
        submit.click();
        expect(mocks.submissions).toBe(1);
      }
      await act(async () => mocks.finish!());
      expect(submit.disabled).toBe(false);
      await act(async () => root.unmount());
      expect(signal.aborted).toBe(true);
      expect(portalHost.isConnected).toBe(false);
      expect(detached).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      page.remove();
      stage.remove();
      if (originalFullscreen)
        Object.defineProperty(document, 'fullscreenElement', originalFullscreen);
      else Reflect.deleteProperty(document, 'fullscreenElement');
    }
  },
);
