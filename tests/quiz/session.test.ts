// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QuizView } from '@/components/scene-renderers/quiz-view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QuizAttempt } from '@/lib/quiz/attempts';
import type { QuizQuestion } from '@/lib/types/stage';

/**
 * One quiz on one page against a stand-in for the Runtime that keeps the rules
 * of the real one: a write follows the attempt it says it follows, or is refused.
 */
const identity = vi.hoisted(() => ({ learnerKey: 'user:a', known: true, turn: 0 }));
vi.mock('@/components/audio/speech-button', () => ({ SpeechButton: () => null }));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/runtime/learner-key', async (original) => ({
  ...(await original<typeof import('@/lib/runtime/learner-key')>()),
  learnerTurn: () => identity.turn,
  getLearnerKey: async () => {
    if (!identity.known) throw new Error('503');
    return identity.learnerKey;
  },
}));

import { answersFor, QuizSession } from '@/lib/quiz/session';

const questions: QuizQuestion[] = [
  {
    id: 'q1',
    type: 'single',
    question: '?',
    options: [
      { value: 'A', label: 'a' },
      { value: 'B', label: 'b' },
    ],
    answer: ['A'],
  },
  { id: 'q2', type: 'short_answer', question: '?' },
];
const url = '/api/v1/courses/c1/quizzes';
const journal = 'quizJournal:c1:s1';

let storage: Map<string, string>;
let server: QuizAttempt | null;
let offline: boolean;
let refusal: { status: number; code: string } | null;
let grade: QuizAttempt['results'];
let requests: { path: string; body: Record<string, unknown>; keepalive?: boolean }[];
let reviewed: number;
let open: QuizSession[];

const wrote = (path: string) => requests.filter((request) => request.path === path);
const graded = (attemptId: string, results = grade): QuizAttempt => ({
  sceneId: 's1',
  attemptId,
  phase: 'graded',
  answers: { q1: 'A', q2: 'text' },
  questions: questions as never,
  results,
  updatedAt: 1,
});

function answer(path: string, body: Record<string, unknown>): Response {
  const refuse = (status: number, code: string) =>
    Response.json({ error: { code, message: code } }, { status });
  if (refusal) return refuse(refusal.status, refusal.code);
  const { attemptId, previous, answers } = body as {
    attemptId: string;
    previous: string | null;
    answers: QuizAttempt['answers'];
  };
  const same = server?.attemptId === attemptId;
  if (path !== 'grading' && !same && (server?.attemptId ?? null) !== previous)
    return refuse(409, 'QUIZ_ATTEMPT_MOVED');
  if (path === 'draft') {
    if (same && server!.phase !== 'answering') return refuse(409, 'QUIZ_ATTEMPT_MOVED');
    server = { sceneId: 's1', attemptId, phase: 'answering', answers, updatedAt: 1 };
  } else if (path !== 'submission' || !same || server!.phase === 'answering') {
    server = { ...graded(attemptId), ...(path === 'submission' ? { answers } : {}) };
  }
  return Response.json(server);
}

function session(): QuizSession {
  const created = new QuizSession({
    stageId: 'c1',
    sceneId: 's1',
    onReviewed: () => (reviewed += 1),
  });
  open.push(created);
  return created;
}

async function loaded(): Promise<QuizSession> {
  const created = session();
  await created.load();
  await vi.advanceTimersByTimeAsync(0);
  return created;
}

const settle = () => vi.advanceTimersByTimeAsync(1_000);

beforeEach(() => {
  vi.useFakeTimers();
  storage = new Map();
  server = null;
  offline = false;
  refusal = null;
  grade = [
    { questionId: 'q1', status: 'correct', earned: 1 },
    { questionId: 'q2', status: 'correct', earned: 1 },
  ];
  requests = [];
  reviewed = 0;
  open = [];
  Object.assign(identity, { learnerKey: 'user:a', known: true });
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // As on a page that is not served over HTTPS.
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (offline) throw new TypeError('Failed to fetch');
    if (init.method === 'GET') {
      expect(input).toBe(url);
      return Response.json({ attempts: server ? [server] : [] });
    }
    const path = input.replace(`${url}/s1/`, '');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push({ path, body, keepalive: init.keepalive });
    return answer(path, body);
  });
});

afterEach(() => {
  for (const created of open) created.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a quiz on one page', () => {
  it('reads the latest result on window focus while the page stays visible', async () => {
    server = graded('first');
    const root = createRoot(document.createElement('div'));
    const load = vi.spyOn(QuizSession.prototype, 'load');
    try {
      await act(async () => {
        root.render(createElement(QuizView, { stageId: 'c1', sceneId: 's1', questions }));
      });
      const quiz = load.mock.contexts[0] as QuizSession;
      server = { ...graded('second'), answers: { q1: 'B', q2: 'elsewhere' } };
      await act(async () => void window.dispatchEvent(new Event('focus')));
      expect(quiz.getState().answers).toEqual(server.answers);

      await act(async () => {
        quiz.startOver();
        quiz.start();
        quiz.setAnswer('q2', 'here');
        await quiz.sendDraft();
      });
      server = graded('third');
      await act(async () => void window.dispatchEvent(new Event('focus')));
      expect(quiz.getState().answers).toEqual({ q2: 'here' });
    } finally {
      act(() => root.unmount());
      load.mockRestore();
    }
  });

  it('keeps a refused submission for a new attempt after the latest result', async () => {
    server = graded('first');
    const quiz = await loaded();
    server = graded('second');
    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q1', 'B');
    quiz.setAnswer('q2', 'my answer');
    await quiz.submit('en-US', questions);
    const answers = { q1: 'B', q2: 'my answer' };
    expect(quiz.getState()).toMatchObject({
      phase: 'answering',
      answers,
      failure: 'QUIZ_ATTEMPT_MOVED',
    });
    expect(JSON.parse(storage.get(journal)!)).toMatchObject({ previous: 'second', answers });
    expect(wrote('submission')).toHaveLength(1);
    expect(reviewed).toBe(0);

    await quiz.submit('en-US', questions);
    const [refused, retry] = wrote('submission');
    expect(retry!.body.attemptId).not.toBe(refused!.body.attemptId);
    expect(retry!.body).toMatchObject({ previous: 'second', answers });
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', answers, failure: null });
    expect(storage.has(journal)).toBe(false);
  });

  it('keeps answers of an attempt begun again when another window handed one in first', async () => {
    server = graded('first');
    const quiz = await loaded();
    server = graded('second');
    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q2', 'my answer');
    await quiz.sendDraft();
    expect(quiz.getState()).toMatchObject({ phase: 'answering', answers: { q2: 'my answer' } });
    const [refused, retry] = wrote('draft');
    expect(retry!.body.attemptId).not.toBe(refused!.body.attemptId);
    expect(retry!.body).toMatchObject({ previous: 'second', answers: { q2: 'my answer' } });
    expect(storage.has(journal)).toBe(false);
  });

  it('keeps answers given after this very attempt was handed in elsewhere', async () => {
    server = graded('first');
    const quiz = await loaded();
    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q2', 'here');
    await quiz.sendDraft();
    server = { ...graded(server!.attemptId), answers: { q1: 'B', q2: 'elsewhere' } };
    quiz.setAnswer('q2', 'here again');
    await quiz.sendDraft();
    const handedIn = wrote('draft')[1]!.body.attemptId;
    expect(quiz.getState()).toMatchObject({ phase: 'answering', answers: { q2: 'here again' } });
    expect(wrote('draft')[2]!.body).toMatchObject({
      previous: handedIn,
      answers: { q2: 'here again' },
    });
    expect(storage.has(journal)).toBe(false);
  });

  it('shows the result when this very attempt was handed in elsewhere with the same answers', async () => {
    const quiz = await loaded();
    quiz.start();
    quiz.setAnswer('q1', 'A');
    await quiz.sendDraft();
    server = graded(server!.attemptId);
    quiz.setAnswer('q2', 'text');
    await quiz.sendDraft();
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', answers: server.answers });
    expect(wrote('draft')).toHaveLength(2);
    expect(storage.has(journal)).toBe(false);
  });

  it('keeps a submission without a network, also when the page is opened again after another window handed the attempt in', async () => {
    const quiz = await loaded();
    quiz.start();
    quiz.setAnswer('q1', 'A');
    await quiz.sendDraft();
    quiz.setAnswer('q1', 'B');
    offline = true;
    await quiz.submit('en-US', questions);
    quiz.close();
    offline = false;
    server = graded(server!.attemptId);
    const handedIn = server.attemptId;
    const next = await loaded();
    expect(next.getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
    await settle();
    expect(server).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
    expect(server!.attemptId).not.toBe(handedIn);

    // Nothing is begun when only the answer to the submission was lost.
    storage.set(
      journal,
      JSON.stringify({
        attemptId: 'x',
        previous: null,
        answers: graded('x').answers,
        learnerKey: 'user:a',
      }),
    );
    server = graded('x');
    expect((await loaded()).getState().phase).toBe('reviewing');
    expect(storage.has(journal)).toBe(false);
  });

  it('goes on with the draft of another window that refuses a submission', async () => {
    server = graded('first');
    const quiz = await loaded();
    const elsewhere = { q1: 'B', q2: 'elsewhere' };
    server = { ...graded('second'), phase: 'answering', answers: elsewhere, results: [] };
    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q1', 'B');
    quiz.setAnswer('q2', 'here');
    await quiz.submit('en-US', questions);
    expect(quiz.getState()).toMatchObject({
      phase: 'answering',
      answers: elsewhere,
      failure: null,
    });
    await quiz.submit('en-US', questions);
    expect(wrote('submission')[1]!.body).toMatchObject({ attemptId: 'second', answers: elsewhere });
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', failure: null });
  });

  it('keeps those answers on the device when the newer result cannot be read', async () => {
    server = graded('first');
    const quiz = await loaded();
    server = graded('second');
    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q2', 'my answer');
    const served = fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await served(input, init);
      offline = true;
      return response;
    });
    await quiz.sendDraft();
    expect(quiz.getState()).toMatchObject({ phase: 'answering', answers: { q2: 'my answer' } });
    expect(storage.has(journal)).toBe(true);
    offline = false;
    vi.stubGlobal('fetch', served);
    await quiz.refresh();
    await vi.waitFor(() => expect(server).toMatchObject({ answers: { q2: 'my answer' } }));
  });

  it('is answered, handed in and graded, and leaves nothing on the device', async () => {
    const quiz = await loaded();
    expect(quiz.getState()).toMatchObject({ status: 'ready', phase: 'not_started' });
    quiz.start();
    quiz.setAnswer('q1', 'A');
    quiz.setAnswer('q2', 'te');
    quiz.setAnswer('q2', 'text');
    expect(storage.has(journal)).toBe(true);
    await settle();
    expect(wrote('draft')).toHaveLength(1);
    expect(storage.size).toBe(0);

    await quiz.submit('zh-CN', questions);
    const attemptId = server!.attemptId;
    expect(attemptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(wrote('submission')).toEqual([
      {
        path: 'submission',
        keepalive: undefined,
        body: {
          attemptId,
          previous: null,
          answers: { q1: 'A', q2: 'text' },
          language: 'zh-CN',
        },
      },
    ]);
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', results: grade, failure: null });
    expect([reviewed, storage.size]).toEqual([1, 0]);
  });

  it('shows what was answered elsewhere, and a grading that is still running', async () => {
    server = {
      sceneId: 's1',
      attemptId: 'x',
      phase: 'answering',
      answers: { q1: 'B' },
      updatedAt: 1,
    };
    expect((await loaded()).getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });

    server = { ...server, phase: 'grading' };
    const quiz = await loaded();
    expect(quiz.getState().phase).toBe('grading');
    server = graded('x');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(quiz.getState().phase).toBe('reviewing');
    expect(reviewed).toBe(1);
  });

  it('keeps answers that could not be sent, and goes on from them the next time', async () => {
    const quiz = await loaded();
    quiz.start();
    offline = true;
    quiz.setAnswer('q1', 'B');
    await settle();
    quiz.close();
    expect(server).toBeNull();

    offline = false;
    const next = await loaded();
    expect(next.getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
    await settle();
    expect(server).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
    expect(storage.size).toBe(0);
  });

  it('keeps what was answered after coming back while the last draft was still on its way', async () => {
    const quiz = await loaded();
    const answered = globalThis.fetch;
    let arrive = () => {};
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      if (init.method === 'PUT') await new Promise<void>((resolve) => (arrive = resolve));
      return answered(input, init);
    });
    quiz.start();
    quiz.setAnswer('q2', 'first');
    quiz.close();
    await vi.advanceTimersByTimeAsync(0);
    vi.stubGlobal('fetch', answered);
    const next = await loaded();
    next.setAnswer('q2', 'first, and more');
    // Only the draft on its way still gets through.
    vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('Failed to fetch')));
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(server).toMatchObject({ answers: { q2: 'first' } });
    expect(JSON.parse(storage.get(journal)!).answers).toEqual({ q2: 'first, and more' });
  });

  it('sends what was answered after coming back only once the last draft has arrived', async () => {
    const quiz = await loaded();
    const answered = globalThis.fetch;
    let arrive = () => {};
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      await new Promise<void>((resolve) => (arrive = resolve));
      return answered(input, init);
    });
    quiz.start();
    quiz.setAnswer('q2', 'first');
    quiz.close();
    await vi.advanceTimersByTimeAsync(0);
    vi.stubGlobal('fetch', answered);
    const next = await loaded();
    next.setAnswer('q2', 'first, and more');
    await settle();
    arrive();
    await settle();
    expect(wrote('draft').map(({ body }) => body.answers)).toEqual([
      { q2: 'first' },
      { q2: 'first, and more' },
    ]);
    expect(server).toMatchObject({ answers: { q2: 'first, and more' } });
    expect(storage.size).toBe(0);
  });

  it('starts over with the quiz of another account on the same page', async () => {
    const quiz = await loaded();
    quiz.start();
    quiz.setAnswer('q1', 'B');
    identity.learnerKey = 'user:b';
    await quiz.load();
    await settle();
    expect(quiz.getState()).toMatchObject({ phase: 'not_started', answers: {} });
    expect(wrote('draft')).toEqual([]);
  });

  it.each([
    ['reloads the quiz', (quiz: QuizSession) => void quiz.load()],
    ['leaves the page', (quiz: QuizSession) => quiz.close()],
  ])('sends nothing that still waits once another account is signed in and %s', async (_, go) => {
    const quiz = await loaded();
    // A draft that is still under way, and fails.
    const answered = globalThis.fetch;
    let fail = (_error: Error) => {};
    vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => (fail = reject)));
    quiz.start();
    quiz.setAnswer('q2', 'of a');
    await settle();
    void quiz.submit('en-US', questions);
    vi.stubGlobal('fetch', answered);
    identity.learnerKey = 'user:b';
    identity.turn += 1;
    go(quiz);
    fail(new TypeError('Failed to fetch'));
    await settle();
    expect(requests).toEqual([]);
    expect(server).toBeNull();
  });

  it('does not send the last answers of the account before when the page is left', async () => {
    const quiz = await loaded();
    quiz.start();
    quiz.setAnswer('q2', 'of a');
    identity.learnerKey = 'user:b';
    identity.turn += 1;
    quiz.close();
    await settle();
    expect(requests).toEqual([]);
    // They wait on the device for whoever gave them.
    expect(JSON.parse(storage.get(journal)!)).toMatchObject({ learnerKey: 'user:a' });
  });

  it('takes over only what the learner left', async () => {
    const leave = (learnerKey: string) =>
      storage.set(
        journal,
        JSON.stringify({ attemptId: 'x', previous: null, answers: { q1: 'B' }, learnerKey }),
      );
    leave('user:b');
    expect((await loaded()).getState()).toMatchObject({ phase: 'not_started', answers: {} });
    leave('user:a');
    expect((await loaded()).getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
  });

  it('stays with the answers when handing in fails, and can be handed in again', async () => {
    const quiz = await loaded();
    quiz.start();
    quiz.setAnswer('q1', 'A');
    quiz.setAnswer('q2', 'text');
    offline = true;
    await quiz.submit('en-US', questions);
    expect(quiz.getState()).toMatchObject({
      phase: 'answering',
      answers: { q1: 'A', q2: 'text' },
      failure: '',
    });
    offline = false;
    refusal = { status: 409, code: 'QUIZ_CHANGED' };
    await quiz.submit('en-US', questions);
    expect(quiz.getState()).toMatchObject({ phase: 'answering', failure: 'QUIZ_CHANGED' });
    refusal = null;
    await quiz.submit('en-US', questions);
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', failure: null });
    const ids = new Set(wrote('submission').map(({ body }) => body.attemptId));
    expect(ids.size).toBe(1);
  });

  it('begins a new attempt after the result of another tab', async () => {
    const [one, two] = [await loaded(), await loaded()];
    one.start();
    one.setAnswer('q1', 'A');
    one.setAnswer('q2', 'text');
    await one.submit('en-US', questions);
    two.start();
    two.setAnswer('q1', 'B');
    await settle();
    expect(two.getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
    expect(wrote('draft').at(-1)!.body).toMatchObject({
      previous: wrote('submission')[0]!.body.attemptId,
      answers: { q1: 'B' },
    });
  });

  it('keeps answers whose attempt another window handed in with other ones', async () => {
    const one = await loaded();
    one.start();
    one.setAnswer('q1', 'A');
    await settle();
    // Goes on with the same draft.
    const two = await loaded();
    two.setAnswer('q1', 'B');
    await one.submit('en-US', questions);
    await two.submit('en-US', questions);
    expect(two.getState()).toMatchObject({
      phase: 'answering',
      answers: { q1: 'B' },
      failure: 'QUIZ_ATTEMPT_MOVED',
    });
    expect(JSON.parse(storage.get(journal)!)).toMatchObject({ answers: { q1: 'B' } });
    expect(server).toMatchObject({ answers: { q1: 'A' } });
    await two.submit('en-US', questions);
    expect(two.getState()).toMatchObject({ phase: 'reviewing', answers: { q1: 'B' } });
    expect(server).toMatchObject({ phase: 'graded', answers: { q1: 'B' } });
  });

  it.each([
    ['changed the answers', 'A'],
    ['handed in the shared draft', null],
  ])('keeps a submission without a network when the other window %s', async (_, changed) => {
    const one = await loaded();
    one.start();
    one.setAnswer('q2', 'shared');
    await settle();
    const two = await loaded();
    two.setAnswer('q1', 'B');
    offline = true;
    await two.submit('en-US', questions);
    offline = false;
    if (changed) one.setAnswer('q1', changed);
    await one.submit('en-US', questions);
    const handedIn = server!.attemptId;
    // The one that handed in shows its result, whatever the device keeps.
    expect(one.getState().phase).toBe('reviewing');
    await one.refresh();
    expect(one.getState().phase).toBe('reviewing');

    // Reloaded: its last request does not arrive.
    offline = true;
    two.close();
    await settle();
    offline = false;
    await one.refresh();
    expect(one.getState().phase).toBe('reviewing');
    const next = await loaded();
    expect(next.getState()).toMatchObject({
      phase: 'answering',
      answers: { q1: 'B', q2: 'shared' },
    });
    await settle();
    expect(server).toMatchObject({ phase: 'answering', answers: { q1: 'B', q2: 'shared' } });
    expect(server!.attemptId).not.toBe(handedIn);
    expect(storage.has(journal)).toBe(false);
  });

  it('compares the answers of two windows that each began again', async () => {
    server = graded('first');
    const quiz = await loaded();
    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q1', 'A');
    quiz.setAnswer('q2', 'text');
    server = graded('second');
    await settle();
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', failure: null });
    expect(server).toMatchObject({ attemptId: 'second', phase: 'graded' });
    expect(storage.has(journal)).toBe(false);

    quiz.startOver();
    quiz.start();
    quiz.setAnswer('q1', 'B');
    offline = true;
    quiz.close();
    await settle();
    offline = false;
    server = graded('third');
    const next = await loaded();
    expect(next.getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
    await settle();
    expect(wrote('draft').at(-1)!.body).toMatchObject({ previous: 'third', answers: { q1: 'B' } });
    expect(server).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
  });

  it('has another go at what the model did not grade', async () => {
    const ungraded = { questionId: 'q2', status: 'ungraded', earned: 0 } as const;
    server = graded('x', [grade![0]!, ungraded]);
    const quiz = await loaded();
    offline = true;
    await quiz.gradeAgain();
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', failure: '' });
    offline = false;
    await quiz.gradeAgain();
    expect(wrote('grading').map(({ body }) => body)).toEqual([{ attemptId: 'x' }]);
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', results: grade });
  });

  it('is taken again as a new attempt that follows the last one', async () => {
    server = graded('x');
    const quiz = await loaded();
    quiz.startOver();
    expect(quiz.getState()).toMatchObject({ phase: 'not_started', answers: {}, results: [] });
    // Looking away and back does not bring the old result back.
    await quiz.refresh();
    expect(quiz.getState().phase).toBe('not_started');
    quiz.start();
    quiz.setAnswer('q1', 'B');
    await settle();
    expect(wrote('draft').at(-1)!.body).toMatchObject({ previous: 'x', answers: { q1: 'B' } });
    expect(server).toMatchObject({ phase: 'answering', answers: { q1: 'B' } });
  });

  it('lets only a small last request outlive the page', async () => {
    const quiz = await loaded();
    quiz.start();
    quiz.setAnswer('q2', 'short');
    await quiz.sendDraft({ leaving: true });
    quiz.setAnswer('q2', '长'.repeat(20_000));
    await quiz.sendDraft({ leaving: true });
    expect(wrote('draft').map(({ keepalive }) => !!keepalive)).toEqual([true, false]);
  });

  it('can be loaded again when it could not be read', async () => {
    offline = true;
    const quiz = await loaded();
    expect(quiz.getState().status).toBe('error');
    offline = false;
    await quiz.load();
    expect(quiz.getState()).toMatchObject({ status: 'ready', phase: 'not_started' });
  });

  it('opens only once it is known whose answers it keeps', async () => {
    identity.known = false;
    const quiz = await loaded();
    expect(quiz.getState().status).toBe('error');
    identity.known = true;
    await quiz.load();
    expect(quiz.getState()).toMatchObject({ status: 'ready', phase: 'not_started' });
  });

  it('drops answers that no longer fit the questions', () => {
    const [choice] = questions;
    expect(
      answersFor([{ ...choice!, type: 'multiple' }, questions[1]!], {
        q1: ['A', 'gone'],
        q2: 'text',
        removed: 'A',
      }),
    ).toEqual({ q1: ['A'], q2: 'text' });
    expect(answersFor([choice!], { q1: 'gone' })).toEqual({});
  });
});
