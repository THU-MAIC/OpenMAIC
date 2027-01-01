// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProjectClient,
  GuidedStudy,
  useGuidedStudy,
} from '@/components/scene-renderers/pbl/v2/guided-study';
import { PBLV2Chat } from '@/components/scene-renderers/pbl/v2/chat';
import { PBL_SIMULATOR_AGENT_ID } from '@/lib/pbl/v2/operations/kernel/progress';
import { resetRuntimeStorageForTests } from '@/lib/runtime/config';
import {
  flushStageSave,
  hasQueuedWholeDocumentChange,
  hasUnsavedSceneEdit,
  isStageWriteInFlight,
  useStageStore,
} from '@/lib/store/stage';
import { isPBLProjectV2, type PBLProjectV2 } from '@/lib/pbl/v2/types';
import type { PblStudy } from '@/runtime/contract/generated/sdk';

const SpeechButton = vi.hoisted(() =>
  vi.fn<(props: { onTranscription: (text: string) => void }) => null>(() => null),
);
vi.mock('@/components/audio/speech-button', () => ({ SpeechButton }));
vi.mock('@/components/scene-renderers/pbl/v2/markdown-text', () => ({
  MarkdownText: ({ content }: { content: string }) => content,
}));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    locale: 'en',
    t: (key: string) => {
      if (key === 'hostErrors:SIGN_IN_TO_CONTINUE') return 'Sign in to continue.';
      if (key === 'errors.UNKNOWN_REFUSAL' || key.startsWith('hostErrors:')) return '';
      return key;
    },
  }),
}));
const { hydrate, updateScene } = vi.hoisted(() => ({
  hydrate: vi.fn(async () => [{ content: { title: 'Restored' } }]),
  updateScene: vi.fn(),
}));
vi.mock('@/lib/pbl/v2/runtime/hydration', () => ({ hydratePBLScenesFromRuntime: hydrate }));
vi.mock('@/lib/store/stage', async () => {
  const { createStore } = await import('zustand/vanilla');
  return {
    useStageStore: createStore(() => ({
      scenes: [{ id: 'scene' }],
      updateScene,
      stageSyncRequest: 0,
    })),
    hasQueuedWholeDocumentChange: vi.fn(),
    hasUnsavedSceneEdit: vi.fn(),
    isStageWriteInFlight: vi.fn(),
    flushStageSave: vi.fn(),
  };
});

function snapshot(id: string, busy = true): PblStudy {
  return {
    seq: 9,
    view: {
      id,
      title: 'Study',
      revision: 7,
      busy,
      actions: [],
      reportAvailable: false,
      state: {
        status: 'running',
        position: { milestoneIndex: 0, stageIndex: 0, milestoneId: null },
      },
      stage: { kind: 'guided' },
      role: null,
      messages: [],
      decisions: [],
      questions: [],
      guided: {
        project: { title: id, uiPhase: 'workspace', milestones: [], roles: [], threads: [] },
        retryable: false,
      },
    },
  };
}

const base = '/api/v1/pbl-studies';
const overview = (studyId: string | null, started = true, title = 'A lesson') =>
  Response.json({
    studyId,
    started,
    hero: {
      title,
      description: 'Interview practice',
      instructorName: 'Alex',
      milestoneCount: 3,
      taskCount: 4,
      scenario: { characterName: 'Jamie', roleplayCount: 1 },
    },
  });
const events = (frame: object) => new Response('data: ' + JSON.stringify(frame) + '\n\n');
const receipt = (id: string) => Response.json({ resource: { id }, seq: 9 });
const conflict = () => Response.json({ error: { code: 'PBL_HISTORY_CONFLICT' } }, { status: 409 });
const key = (init?: RequestInit) => new Headers(init?.headers).get('idempotency-key');

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  resetRuntimeStorageForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('sends only the revision, locale and the selected action inputs through the SDK', async () => {
  const send = vi.fn<typeof fetch>(async () => receipt('study'));
  const client = createProjectClient(send);
  const signal = new AbortController().signal;
  const study = snapshot('study');
  const message = { microtaskId: 'task', text: 'Question' };
  const submission = { microtaskId: 'task', kind: 'text', content: 'Answer' } as const;
  const attachment = {
    ...submission,
    kind: 'file',
    filename: 'work.pdf',
    mimeType: 'application/pdf',
    fileAssetId: 'asset-1',
  } as const;
  const cases: [Parameters<typeof client.act>[2], string, object][] = [
    [{ action: 'launch' }, 'launch', {}],
    [{ action: 'message', ...message }, 'message', message],
    [{ action: 'submit', submission }, 'submit', submission],
    [{ action: 'submit', submission: attachment }, 'submit', attachment],
    [{ action: 'complete_pending_task' }, 'confirm-task', {}],
    [{ action: 'continue_handover' }, 'continue-milestone', {}],
    [{ action: 'enter_scenario' }, 'enter-scenario', {}],
    [{ action: 'complete_act' }, 'finish-act', {}],
    [{ action: 'reset' }, 'restart', {}],
    [{ action: 'resume' }, 'resume-step', {}],
  ];
  for (const [intent, path, fields] of cases) {
    await client.act(study, 'en', intent, signal);
    const [url, init] = send.mock.calls.at(-1)!;
    expect(url).toBe(`${base}/study/${path}`);
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(signal);
    expect(new Headers(init?.headers).get('x-openmaic-sandbox')).toBe('1');
    expect(key(init)).toBeTruthy();
    expect(JSON.parse(String(init?.body))).toEqual({ revision: 7, uiLocale: 'en', ...fields });
  }
});

it('replays a lost command with its exact key and body, then gives a new intent its own key', async () => {
  const send = vi
    .fn<typeof fetch>(async () => receipt('study'))
    .mockRejectedValueOnce(new TypeError('lost'));
  const client = createProjectClient(send);
  const signal = new AbortController().signal;
  const ask = () =>
    client.act(
      snapshot('study'),
      'en',
      { action: 'message', microtaskId: 'task', text: 'Hello' },
      signal,
    );
  const first = ask();
  await vi.advanceTimersByTimeAsync(500);
  await first;
  await ask();
  expect(send).toHaveBeenCalledTimes(3);
  const [initial, retry, next] = send.mock.calls.map(([, init]) => init);
  expect(key(initial)).toBeTruthy();
  expect(key(retry)).toBe(key(initial));
  expect(retry?.body).toBe(initial?.body);
  expect(key(next)).not.toBe(key(initial));
});

let controls: ReturnType<typeof useGuidedStudy>;
function Progress({ title }: { title: string }) {
  const current = useGuidedStudy();
  useEffect(() => {
    controls = current;
  }, [current]);
  return title + (current?.stream?.draftAssistant ?? '');
}

function Chat({ project }: { project: PBLProjectV2 }) {
  const current = useGuidedStudy()!;
  useEffect(() => {
    controls = current;
  }, [current]);
  return createElement(PBLV2Chat, {
    project,
    onProjectChange: vi.fn(),
    onInstructorStreamingChange: vi.fn(),
    instructorStreaming: current.busy,
    externalStream: current.stream,
  });
}

describe('GuidedStudy handoff', () => {
  let root: Root;
  let host: HTMLDivElement;
  const scroll = HTMLElement.prototype.scrollIntoView;
  const project = snapshot('A lesson').view.guided!.project;
  if (!isPBLProjectV2(project)) throw new Error('Invalid fixture');
  const original = { type: 'pbl' as const, projectV2: project };
  const revised = { ...original, projectV2: { ...project, title: 'Revised lesson' } };
  const saved = () =>
    act(async () => useStageStore.setState((s) => ({ stageSyncRequest: s.stageSyncRequest + 1 })));
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.mocked(hasQueuedWholeDocumentChange).mockReturnValue(false);
    vi.mocked(hasUnsavedSceneEdit).mockReturnValue(false);
    vi.mocked(isStageWriteInFlight).mockReturnValue(false);
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    HTMLElement.prototype.scrollIntoView = scroll;
  });
  async function mount(
    send: typeof fetch,
    children: Parameters<typeof GuidedStudy>[0]['children'] = (project) =>
      createElement(Progress, { title: project.title }),
    design: Parameters<typeof GuidedStudy>[0]['design'] = original,
  ) {
    vi.stubGlobal('fetch', send);
    const props: Parameters<typeof GuidedStudy>[0] = {
      courseId: 'course',
      sceneId: 'scene',
      design,
      children,
    };
    await act(async () => root.render(createElement(GuidedStudy, props)));
  }

  it('waits for a duplicated page to be saved before its first preview', async () => {
    const save = Promise.withResolvers<void>();
    vi.mocked(hasQueuedWholeDocumentChange).mockReturnValue(true);
    vi.mocked(flushStageSave).mockReturnValueOnce(save.promise);
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(overview(null, false));
    await mount(send);
    expect(flushStageSave).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    vi.mocked(hasQueuedWholeDocumentChange).mockReturnValue(false);
    await act(async () => save.resolve());
    expect(send).toHaveBeenCalledOnce();
    expect(host.querySelector('h1')?.textContent).toBe('A lesson');
  });

  it('waits for a separate whole-course write after the queue drains', async () => {
    vi.mocked(hasUnsavedSceneEdit).mockReturnValue(true);
    vi.mocked(isStageWriteInFlight).mockReturnValue(true);
    vi.mocked(flushStageSave).mockResolvedValueOnce();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(overview(null, false));
    await mount(send);
    expect(host.textContent).toContain('common.loading');
    expect(send).not.toHaveBeenCalled();
    vi.mocked(hasUnsavedSceneEdit).mockReturnValue(false);
    vi.mocked(isStageWriteInFlight).mockReturnValue(false);
    await saved();
    expect(host.querySelector('h1')?.textContent).toBe('A lesson');
  });

  it('offers retry after a failed save and recovers when autosave succeeds', async () => {
    vi.mocked(hasQueuedWholeDocumentChange).mockReturnValue(true);
    vi.mocked(flushStageSave).mockRejectedValueOnce(new Error('offline'));
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(overview(null, false));
    await mount(send);
    expect(host.textContent).toContain('common.retry');
    expect(send).not.toHaveBeenCalled();
    vi.mocked(hasQueuedWholeDocumentChange).mockReturnValue(false);
    await saved();
    expect(host.querySelector('h1')?.textContent).toBe('A lesson');
    await saved();
    expect(send).toHaveBeenCalledOnce();
  });

  it('refreshes the unbound cover after a design edit on the same page', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview(null, false))
      .mockResolvedValueOnce(overview(null, false, 'Revised lesson'));
    await mount(send);
    const save = Promise.withResolvers<void>();
    vi.mocked(hasUnsavedSceneEdit).mockReturnValue(true);
    vi.mocked(flushStageSave).mockReturnValueOnce(save.promise);
    await mount(send, undefined, revised);
    expect(hasUnsavedSceneEdit).toHaveBeenCalledWith('course', 'scene');
    expect(send).toHaveBeenCalledOnce();
    expect(host.querySelector('button')).toBeNull();
    vi.mocked(hasUnsavedSceneEdit).mockReturnValue(false);
    await act(async () => save.resolve());
    expect(host.querySelector('h1')?.textContent).toBe('Revised lesson');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('leaves the bound stream and local draft mounted when the design changes', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('bound'))
      .mockResolvedValueOnce(Response.json(snapshot('bound', false)))
      .mockResolvedValueOnce(new Response(''));
    const editor = () => createElement('textarea');
    await mount(send, editor);
    const draft = host.querySelector('textarea')!;
    draft.value = 'Unsent';
    await mount(send, editor, revised);
    expect(host.querySelector('textarea')).toBe(draft);
    expect(draft.value).toBe('Unsent');
    expect(send.mock.calls[2][1]?.signal?.aborted).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    'previews without writing and avoids duplicate launches (started elsewhere: %s)',
    async (alreadyStarted) => {
      const cover = snapshot('bound', false);
      if (!alreadyStarted) cover.view.guided!.project.uiPhase = 'hero';
      const active = snapshot('bound');
      active.seq++;
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(overview(null, false))
        .mockResolvedValueOnce(receipt('bound'))
        .mockResolvedValueOnce(Response.json(cover))
        .mockResolvedValueOnce(new Response(''))
        .mockResolvedValueOnce(receipt('bound'))
        .mockResolvedValueOnce(Response.json(active));
      await mount(send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(base + '/project?courseId=course&sceneId=scene');
      expect(host.textContent).toContain('Jamie');
      await act(async () => host.querySelector('button')!.click());
      expect(
        send.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url),
      ).toEqual(alreadyStarted ? [base] : [base, base + '/bound/launch']);
      expect(host.textContent).toBe('bound');
    },
  );

  it('adopts interrupted browser work without replaying the opener', async () => {
    const interrupted = snapshot('legacy', false);
    interrupted.view.guided!.retryable = true;
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview(null))
      .mockResolvedValueOnce(receipt('legacy'))
      .mockResolvedValueOnce(Response.json(interrupted))
      .mockResolvedValueOnce(new Response(''));
    await mount(send);
    expect(controls?.retryable).toBe(true);
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      base + '/project?courseId=course&sceneId=scene',
      base,
      base + '/legacy/snapshot',
      base + '/legacy/events',
    ]);
  });

  it.each(['completed', 'hero'] as const)(
    'drops local %s navigation across a reset even when the reset frame was missed',
    async (local) => {
      const start = snapshot('study', false);
      const next = structuredClone(start);
      next.seq++;
      next.view.guided!.project.runtimeResetEpoch = 1;
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(overview('study'))
        .mockResolvedValueOnce(Response.json(start))
        .mockResolvedValueOnce(new Response(''))
        .mockResolvedValueOnce(events({ type: 'snapshot', ...next }));
      let navigate!: () => void;
      await mount(send, (project, go) => {
        navigate = () => go({ ...project, uiPhase: local });
        return project.uiPhase;
      });
      await act(async () => navigate());
      expect(host.textContent).toBe(local);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(host.textContent).toBe('workspace');
    },
  );

  it.each(['next task', 'roleplay'])(
    'preserves a rejected draft on the same task but isolates text and speech on transition to %s',
    async (transition) => {
      const step = (seq: number, taskId: string) => {
        const study = snapshot('study', false);
        study.seq = seq;
        study.view.revision = seq;
        Object.assign(study.view.guided!.project, {
          roles: [{ type: 'instructor', id: 'teacher' }],
          evaluations: [],
          scenario: transition === 'roleplay' ? { characters: [{ name: 'Jamie' }] } : undefined,
          milestones: [
            {
              status: 'active',
              scenarioStage:
                transition === 'next task' ? undefined : taskId === 'first' ? 'prep' : 'roleplay',
              microtasks: [{ id: taskId, status: 'in_progress' }],
            },
          ],
        });
        return study;
      };
      const next = step(12, 'second');
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(overview('study'))
        .mockResolvedValueOnce(Response.json(step(9, 'first')))
        .mockResolvedValueOnce(new Response(''))
        .mockResolvedValueOnce(
          Response.json({ error: { code: 'INVALID_ENGINE_TRANSITION' } }, { status: 409 }),
        )
        .mockResolvedValueOnce(Response.json(step(10, 'first')))
        .mockResolvedValueOnce(events({ type: 'snapshot', ...next }))
        .mockResolvedValueOnce(receipt('study'))
        .mockResolvedValueOnce(Response.json(next));
      await mount(send, (project) => createElement(Chat, { project }));
      const textarea = () => host.querySelector('textarea')!;
      const submit = () => host.querySelector<HTMLButtonElement>('footer button')!;
      const timeline = host.querySelector('main');
      const oldSpeech = SpeechButton.mock.lastCall![0].onTranscription;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          textarea(),
          'For the first task',
        );
        textarea().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => submit().click());
      expect(textarea().value).toBe('For the first task');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(host.querySelector('main')).toBe(timeline);
      expect(textarea().value).toBe('');
      expect(submit().disabled).toBe(true);
      await act(async () => {
        SpeechButton.mock.lastCall![0].onTranscription('New answer');
        oldSpeech('Late transcript');
      });
      expect(textarea().value).toBe('New answer');
      await act(async () => submit().click());
      expect(textarea().value).toBe('');
      const messages = send.mock.calls
        .filter(([url]) => String(url).endsWith('/message'))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(messages).toEqual([
        { revision: 9, uiLocale: 'en', text: 'For the first task', microtaskId: 'first' },
        { revision: 12, uiLocale: 'en', text: 'New answer', microtaskId: 'second' },
      ]);
    },
  );

  it.each(['character', 'narration'])(
    'shows completed %s text during the second phase until the snapshot replaces it',
    async (speaker) => {
      const pending = snapshot('study');
      const phrase = 'A finished line';
      const project = pending.view.guided!.project;
      Object.assign(project, {
        scenario: { characters: [{ name: 'Jamie' }] },
        evaluations: [],
        milestones: [{ status: 'active', scenarioStage: 'roleplay', microtasks: [] }],
      });
      const complete = structuredClone(pending);
      complete.seq++;
      complete.view.busy = false;
      Object.assign(complete.view.guided!.project, {
        threads: [
          {
            agentId: PBL_SIMULATOR_AGENT_ID,
            messages: [
              {
                id: 'm1',
                roleType: speaker === 'character' ? 'simulator' : 'system',
                content: phrase,
                ts: '2026-01-01',
              },
            ],
          },
        ],
      });
      const frame = {
        type: 'observed',
        draft: {
          revision: 9,
          text: '',
          speaker: speaker === 'character' ? 'narration' : 'character',
          previous: { speaker, text: phrase },
        },
      };
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(overview('study'))
        .mockResolvedValueOnce(Response.json(pending))
        .mockResolvedValueOnce(events(frame))
        .mockResolvedValueOnce(events({ type: 'snapshot', ...complete }));
      await mount(send, (project) => createElement(Chat, { project }));
      expect(host.textContent).toContain(phrase);
      if (speaker === 'character') expect(host.textContent).toContain('pbl.v2.chat.narrating');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(host.textContent?.split(phrase)).toHaveLength(2);
      expect(host.textContent).not.toContain('pbl.v2.chat.narrating');
    },
  );

  it.each([
    ['SIGN_IN_TO_CONTINUE', 'Sign in to continue.'],
    ['UNKNOWN_REFUSAL', 'sandbox.requestFailed'],
  ])('shows a safe message for %s without losing the current study', async (code, expected) => {
    const current = snapshot('study', false);
    current.view.guided!.project.evaluations = [];
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('study'))
      .mockResolvedValueOnce(Response.json(current))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(
        Response.json({ error: { code, message: 'Private details' } }, { status: 429 }),
      )
      .mockResolvedValueOnce(Response.json(current))
      .mockResolvedValueOnce(receipt('study'))
      .mockResolvedValueOnce(Response.json(current));
    await mount(send, (project) => createElement(Chat, { project }));
    const message = { action: 'message', microtaskId: 'task', text: 'A draft' } as const;
    await act(async () => {
      expect(await controls!.act(message)).toBe(false);
    });
    expect(host.querySelector('[role=alert]')?.textContent).toContain(expected);
    expect(host.textContent).not.toContain('Private details');
    await act(async () => {
      expect(await controls!.act(message)).toBe(true);
    });
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('sends the refusal to an open submission dialog instead of the chat behind it', async () => {
    const current = snapshot('study', false);
    current.view.guided!.project.evaluations = [];
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('study'))
      .mockResolvedValueOnce(Response.json(current))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(
        Response.json({ error: { code: 'SIGN_IN_TO_CONTINUE' } }, { status: 429 }),
      )
      .mockResolvedValueOnce(Response.json(current));
    await mount(send, (project) => createElement(Chat, { project }));
    const dialog = vi.fn();
    const submission = { microtaskId: 'task', kind: 'text', content: 'My work' } as const;
    await act(async () => {
      expect(await controls!.act({ action: 'submit', submission }, dialog)).toBe(false);
    });
    expect(dialog).toHaveBeenCalledWith('Sign in to continue.');
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('keeps the localized reason and offers a retry for a failed teaching step', async () => {
    const failed = snapshot('study', false);
    Object.assign(failed.view.guided!, { retryable: true, failureCode: 'PROVIDER_AUTH_FAILED' });
    failed.view.guided!.project.evaluations = [];
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('study'))
      .mockResolvedValueOnce(Response.json(failed))
      .mockResolvedValueOnce(new Response(''));
    await mount(send, (project) => createElement(Chat, { project }));
    expect(host.querySelector('[role=alert]')?.textContent).toContain(
      'errors.PROVIDER_AUTH_FAILED',
    );
    expect(host.querySelector('[role=alert] button')?.textContent).toBe('common.retry');
  });

  it('keeps a lost open response out of legacy mode after the single retry', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview(null))
      .mockRejectedValue(new TypeError('lost'));
    await mount(send);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(send).toHaveBeenCalledTimes(3);
    const [, [url, initial], [, retry]] = send.mock.calls;
    expect(url).toBe(base);
    expect(JSON.parse(String(initial?.body))).toEqual({ courseId: 'course', sceneId: 'scene' });
    expect(key(initial)).toBeTruthy();
    expect(key(retry)).toBe(key(initial));
    expect(host.textContent).toContain('common.retry');
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('keeps both histories intact when opening finds a conflict, including on retry', async () => {
    const send = vi.fn<typeof fetch>(async () => conflict());
    await mount(send);
    expect(host.textContent).toContain('pbl.v2.guidedHistoryConflict');
    await act(async () => host.querySelector('button')!.click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(hydrate).not.toHaveBeenCalled();
    expect(updateScene).not.toHaveBeenCalled();
  });

  it('never goes back to browser writes after a successful open', async () => {
    await mount(
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(overview(null))
        .mockResolvedValueOnce(receipt('study'))
        .mockResolvedValueOnce(conflict()),
    );
    expect(host.textContent).toContain('common.retry');
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('drops private progress on a revoked stream without enabling a legacy writer', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('private'))
      .mockResolvedValueOnce(Response.json(snapshot('private')))
      .mockResolvedValueOnce(Response.json({ error: { code: 'PBL_NOT_FOUND' } }, { status: 404 }));
    await mount(send);
    expect(host.textContent).toContain('common.retry');
    expect(host.textContent).not.toContain('private');
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('keeps the study after a rejected action but clears it when the next read is refused', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('private'))
      .mockResolvedValueOnce(Response.json(snapshot('private', false)))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(
        Response.json({ error: { code: 'INVALID_ENGINE_TRANSITION' } }, { status: 409 }),
      )
      .mockResolvedValueOnce(Response.json(snapshot('private', false)))
      .mockResolvedValueOnce(receipt('private'))
      .mockResolvedValueOnce(Response.json({ error: { code: 'PBL_NOT_FOUND' } }, { status: 404 }));
    await mount(send);
    const message = { action: 'message', microtaskId: 'task', text: 'A draft' } as const;
    await act(async () => {
      expect(await controls!.act(message)).toBe(false);
    });
    expect(host.textContent).toBe('private');
    await act(async () => {
      await controls!.act(message);
    });
    expect(host.textContent).not.toContain('private');
    expect(host.textContent).toContain('common.retry');
    expect(send.mock.calls[2]![1]!.signal?.aborted).toBe(true);
    expect(send).toHaveBeenCalledTimes(7);
  });

  it('blocks a stale callback after switching accounts', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('first'))
      .mockResolvedValueOnce(Response.json(snapshot('first', false)))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(overview('second'))
      .mockResolvedValueOnce(Response.json(snapshot('second', false)))
      .mockResolvedValueOnce(new Response(''));
    await mount(send);
    const oldAct = controls!.act;
    await act(async () => {
      window.dispatchEvent(new Event('auth-change'));
    });
    expect(host.textContent).toBe('second');
    expect(await oldAct({ action: 'reset' })).toBe(false);
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('aborts the previous stream and clears its draft even when owners have the same sequence', async () => {
    const frame = { type: 'observed', draft: { revision: 9, text: ' private draft' } };
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(overview('first'))
      .mockResolvedValueOnce(Response.json(snapshot('first')))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify(frame)}\n\n`))
      .mockResolvedValueOnce(overview('second'))
      .mockResolvedValueOnce(Response.json(snapshot('second')))
      .mockResolvedValueOnce(new Response(''));
    await mount(send);
    expect(host.textContent).toBe('first private draft');
    const [url, stream] = send.mock.calls[2];
    expect(url).toBe(`${base}/first/events`);
    await act(async () => {
      window.dispatchEvent(new Event('auth-change'));
    });
    expect(stream?.signal?.aborted).toBe(true);
    expect(host.textContent).toBe('second');
  });
});
