import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QuizAttempt } from '@/lib/quiz/attempts';
import type { QuizQuestion } from '@/lib/types/stage';

/**
 * One quiz on one page against a stand-in for the Runtime that keeps the rules
 * of the real one: a write follows the attempt it says it follows, or is refused.
 */
const identity = vi.hoisted(() => ({ learnerKey: 'user:a', known: true, turn: 0 }));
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
  } else {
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
  vi.stubGlobal('window', { localStorage });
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

  it('keeps edits made while refocusing a quiz first saved in another tab', async () => {
    const [one, two] = [await loaded(), await loaded()];
    one.start();
    two.start();
    one.setAnswer('q1', 'A');
    one.setAnswer('q2', 'text');
    await settle();

    const refresh = two.refresh();
    two.setAnswer('q1', 'B');
    await refresh;
    await settle();
    expect(two.getState()).toMatchObject({ phase: 'answering', answers: { q1: 'B', q2: 'text' } });
    expect(server).toMatchObject({ answers: { q1: 'B', q2: 'text' } });
    expect(storage.has(journal)).toBe(false);
    await two.submit('en-US', questions);
    expect(server).toMatchObject({ phase: 'graded', answers: { q1: 'B' } });
  });

  it('keeps a conflicting submission editable without handing it in again', async () => {
    const [one, two] = [await loaded(), await loaded()];
    one.start();
    one.setAnswer('q1', 'A');
    await settle();
    two.start();
    two.setAnswer('q1', 'B');
    two.setAnswer('q2', 'new');
    await two.submit('en-US', questions);
    await settle();
    expect(two.getState()).toMatchObject({
      phase: 'answering',
      answers: { q1: 'B', q2: 'new' },
      failure: 'QUIZ_ATTEMPT_MOVED',
    });
    expect(wrote('submission')).toHaveLength(1);
    expect(server).toMatchObject({ phase: 'answering', answers: { q1: 'B', q2: 'new' } });
  });

  it('shows the result of another tab instead of writing over it', async () => {
    const [one, two] = [await loaded(), await loaded()];
    one.start();
    one.setAnswer('q1', 'A');
    one.setAnswer('q2', 'text');
    await one.submit('en-US', questions);
    two.start();
    two.setAnswer('q1', 'B');
    await settle();
    expect(two.getState()).toMatchObject({ phase: 'reviewing', answers: { q1: 'A', q2: 'text' } });
    expect(server).toMatchObject({ phase: 'graded', answers: { q1: 'A' } });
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

  it('keeps a choice in the form the edited question takes', () => {
    const [choice] = questions;
    expect(answersFor([{ ...choice!, type: 'multiple' }], { q1: 'A' })).toEqual({ q1: ['A'] });
    expect(answersFor([choice!], { q1: ['A', 'B'] })).toEqual({});
    expect(answersFor(questions, { q2: ['A'] })).toEqual({});
  });

  it('hands in the one remaining choice of a draft after a change to single choice', async () => {
    server = {
      sceneId: 's1',
      attemptId: 'x',
      phase: 'answering',
      answers: { q1: ['A', 'gone'], q2: 'text' },
      updatedAt: 1,
    };
    const quiz = await loaded();
    const answers = { q1: 'A', q2: 'text' };
    expect(answersFor(questions, quiz.getState().answers)).toEqual(answers);
    await quiz.submit('en-US', questions);
    expect(wrote('submission')[0]!.body.answers).toEqual(answers);
    expect(quiz.getState()).toMatchObject({ phase: 'reviewing', answers });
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
