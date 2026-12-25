// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProjectClient,
  GuidedStudy,
  useGuidedStudy,
} from '@/components/scene-renderers/pbl/v2/guided-study';
import { legacyCourseToken } from '@/lib/pbl/v2/runtime/managed-course';
import { resetRuntimeStorageForTests } from '@/lib/runtime/config';
import type { PblStudy } from '@/runtime/contract/generated/sdk';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en', t: (key: string) => key }),
}));
const { hydrate, updateScene } = vi.hoisted(() => ({
  hydrate: vi.fn(async () => [{ content: { title: 'Restored' } }]),
  updateScene: vi.fn(),
}));
vi.mock('@/lib/pbl/v2/runtime/hydration', () => ({ hydratePBLScenesFromRuntime: hydrate }));
vi.mock('@/lib/store/stage', () => ({
  useStageStore: { getState: () => ({ scenes: [{ id: 'scene' }], updateScene }) },
}));

function snapshot(id: string): PblStudy {
  return {
    seq: 9,
    view: {
      id,
      title: 'Study',
      revision: 7,
      busy: true,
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
  const priorQuizResults = [
    {
      sceneId: 'quiz',
      sceneTitle: 'Quiz',
      totalQuestions: 1,
      correctCount: 1,
      incorrectCount: 0,
      unscoredCount: 0,
      accuracy: 1,
    },
  ];
  const cases: [Parameters<typeof client.act>[2], string, object][] = [
    [{ action: 'launch', priorQuizResults }, 'launch', { priorQuizResults }],
    [{ action: 'message', ...message }, 'message', message],
    [{ action: 'submit', submission }, 'submit', submission],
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

function Progress({ title }: { title: string }) {
  const controls = useGuidedStudy();
  return title + (controls?.stream?.draftAssistant ?? '');
}

describe('GuidedStudy handoff', () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
  });
  async function mount(send: typeof fetch) {
    vi.stubGlobal('fetch', send);
    const props: Parameters<typeof GuidedStudy>[0] = {
      courseId: 'course',
      sceneId: 'scene',
      legacy: 'Legacy',
      children: (project) => createElement(Progress, { title: project.title }),
    };
    await act(async () => root.render(createElement(GuidedStudy, props)));
  }

  it('keeps a lost open response out of legacy mode after the single retry', async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('lost'));
    await mount(send);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(send).toHaveBeenCalledTimes(2);
    const [[url, initial], [, retry]] = send.mock.calls;
    expect(url).toBe(base);
    expect(JSON.parse(String(initial?.body))).toEqual({ courseId: 'course', sceneId: 'scene' });
    expect(key(initial)).toBeTruthy();
    expect(key(retry)).toBe(key(initial));
    expect(host.textContent).toContain('common.retry');
    expect(legacyCourseToken('course')).toBeUndefined();
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('restores legacy progress only on an explicit conflict before handoff', async () => {
    await mount(async () => conflict());
    expect(updateScene).toHaveBeenCalledWith('scene', { content: { title: 'Restored' } });
    expect(host.textContent).toBe('Legacy');
  });

  it('never goes back to browser writes after a successful open', async () => {
    await mount(
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(receipt('study'))
        .mockResolvedValueOnce(conflict()),
    );
    expect(host.textContent).toContain('common.retry');
    expect(hydrate).not.toHaveBeenCalled();
    expect(legacyCourseToken('course')).toBeUndefined();
  });

  it('drops private progress on a revoked stream without enabling a legacy writer', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(receipt('private'))
      .mockResolvedValueOnce(Response.json(snapshot('private')))
      .mockResolvedValueOnce(Response.json({ error: { code: 'PBL_NOT_FOUND' } }, { status: 404 }));
    await mount(send);
    expect(host.textContent).toContain('common.retry');
    expect(host.textContent).not.toContain('private');
    expect(legacyCourseToken('course')).toBeUndefined();
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('aborts the previous stream and clears its draft even when owners have the same sequence', async () => {
    const frame = { type: 'observed', draft: { revision: 9, text: ' private draft' } };
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(receipt('first'))
      .mockResolvedValueOnce(Response.json(snapshot('first')))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify(frame)}\n\n`))
      .mockResolvedValueOnce(receipt('second'))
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
