import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { BrowserRuntimeStore, type RuntimeStore } from '@openmaic/storage';
import {
  importLegacyQuizSnapshot,
  recordQuizAttempt,
  type QuizAttemptRuntimeDeps,
} from '@/lib/legacy-browser-import/quiz-attempts';
import {
  ANSWERS_KEY_PREFIX,
  ATTEMPT_ID_KEY_PREFIX,
  DRAFT_KEY_PREFIX,
  RESULTS_KEY_PREFIX,
  readLegacyQuizStateSnapshot,
} from '@/lib/quiz/persistence';
import type { QuestionResult } from '@/lib/quiz/grading';

const values = new Map<string, string>();
const localStorageStub = {
  get length() {
    return values.size;
  },
  clear: () => values.clear(),
  getItem: (key: string) => values.get(key) ?? null,
  key: (index: number) => [...values.keys()][index] ?? null,
  removeItem: (key: string) => void values.delete(key),
  setItem: (key: string, value: string) => void values.set(key, String(value)),
} as Storage;

const results: QuestionResult[] = [
  { questionId: 'q1', correct: true, status: 'correct', earned: 1 },
];

function makeStore(): RuntimeStore {
  return new BrowserRuntimeStore({
    indexedDB: new IDBFactory(),
    dbName: `quiz-runtime-read-${Math.random()}`,
  });
}

function deps(store: RuntimeStore, learnerKey: string): QuizAttemptRuntimeDeps {
  let tick = 0;
  return {
    store,
    learnerKey,
    now: () => new Date(Date.UTC(2026, 6, 14, 12, 0, tick++)).toISOString(),
    mintRecordId: () => `record-${learnerKey}-${tick}`,
  };
}

const quiz = { stageId: 'stage-1', sceneId: 'quiz-1' };

/** Import what the keys hold, and read the learner's latest attempt back. */
async function imported(runtimeDeps: QuizAttemptRuntimeDeps) {
  await importLegacyQuizSnapshot(quiz, readLegacyQuizStateSnapshot(quiz.sceneId), runtimeDeps);
  const store = runtimeDeps.store!;
  const session = (await store.listSessions(quiz.stageId, runtimeDeps.learnerKey!)).at(-1)!;
  const record = (await store.listRecords(session.id)).at(-1)!;
  return { sessionId: session.id, status: session.status, ...(record.payload as object) };
}

describe('the import of the quiz keys of earlier versions', () => {
  beforeEach(() => {
    values.clear();
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('window', { localStorage: localStorageStub });
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      configurable: true,
      value: IDBKeyRange,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a stronger runtime submission over a stale legacy draft', async () => {
    const store = makeStore();
    const runtimeDeps = deps(store, 'learner-a');
    await recordQuizAttempt(
      {
        stageId: 'stage-1',
        sceneId: 'quiz-1',
        attemptId: 'runtime-attempt',
        phase: 'submitted',
        answers: { q1: 'runtime' },
      },
      runtimeDeps,
    );
    localStorageStub.setItem(DRAFT_KEY_PREFIX + 'quiz-1', JSON.stringify({ q1: 'legacy' }));

    const loaded = await imported(runtimeDeps);

    expect(loaded).toMatchObject({ phase: 'submitted', answers: { q1: 'runtime' } });
  });

  it('imports a reviewed legacy result over a weaker runtime submission', async () => {
    const store = makeStore();
    const runtimeDeps = deps(store, 'learner-a');
    await recordQuizAttempt(
      {
        stageId: 'stage-1',
        sceneId: 'quiz-1',
        attemptId: 'runtime-attempt',
        phase: 'submitted',
        answers: { q1: 'A' },
      },
      runtimeDeps,
    );
    localStorageStub.setItem(ANSWERS_KEY_PREFIX + 'quiz-1', JSON.stringify({ q1: 'A' }));
    localStorageStub.setItem(RESULTS_KEY_PREFIX + 'quiz-1', JSON.stringify(results));

    const loaded = await imported(runtimeDeps);

    expect(loaded).toMatchObject({
      phase: 'reviewed',
      status: 'completed',
      answers: { q1: 'A' },
      results,
    });
  });

  it('imports legacy submitted answers without graded results', async () => {
    const store = makeStore();
    const runtimeDeps = deps(store, 'learner-a');
    localStorageStub.setItem(ANSWERS_KEY_PREFIX + 'quiz-1', JSON.stringify({ q1: ['A', 'B'] }));

    const loaded = await imported(runtimeDeps);

    expect(loaded).toMatchObject({
      phase: 'submitted',
      status: 'active',
      answers: { q1: ['A', 'B'] },
    });
  });

  it('keeps a newer legacy retry over an older reviewed runtime attempt', async () => {
    const store = makeStore();
    const runtimeDeps = deps(store, 'learner-a');
    await recordQuizAttempt(
      {
        stageId: 'stage-1',
        sceneId: 'quiz-1',
        attemptId: 'old-attempt',
        phase: 'reviewed',
        answers: { q1: 'A' },
        results,
      },
      runtimeDeps,
    );
    localStorageStub.setItem(ATTEMPT_ID_KEY_PREFIX + 'quiz-1', 'new-retry');
    localStorageStub.setItem(DRAFT_KEY_PREFIX + 'quiz-1', JSON.stringify({ q1: 'B' }));

    const loaded = await imported(runtimeDeps);

    expect(loaded).toMatchObject({
      sessionId: 'new-retry',
      phase: 'draft',
      status: 'active',
      answers: { q1: 'B' },
    });
  });

  it('keeps a pointer-only legacy retry as an empty draft attempt', async () => {
    const store = makeStore();
    const runtimeDeps = deps(store, 'learner-a');
    await recordQuizAttempt(
      {
        stageId: 'stage-1',
        sceneId: 'quiz-1',
        attemptId: 'old-attempt',
        phase: 'reviewed',
        answers: { q1: 'A' },
        results,
      },
      runtimeDeps,
    );
    localStorageStub.setItem(ATTEMPT_ID_KEY_PREFIX + 'quiz-1', 'new-empty-retry');

    const loaded = await imported(runtimeDeps);

    expect(loaded).toMatchObject({
      sessionId: 'new-empty-retry',
      phase: 'draft',
      status: 'active',
      answers: {},
    });
  });

  it('imports a newer equal-phase legacy draft over its stale shadow record', async () => {
    const store = makeStore();
    const runtimeDeps = deps(store, 'learner-a');
    await recordQuizAttempt(
      {
        stageId: 'stage-1',
        sceneId: 'quiz-1',
        attemptId: 'same-attempt',
        phase: 'draft',
        answers: { q1: 'stale' },
      },
      runtimeDeps,
    );
    localStorageStub.setItem(ATTEMPT_ID_KEY_PREFIX + 'quiz-1', 'same-attempt');
    localStorageStub.setItem(DRAFT_KEY_PREFIX + 'quiz-1', JSON.stringify({ q1: 'latest' }));

    const loaded = await imported(runtimeDeps);

    expect(loaded).toMatchObject({
      sessionId: 'same-attempt',
      phase: 'draft',
      answers: { q1: 'latest' },
    });
  });
});
