import { beforeEach, describe, expect, it, vi } from 'vitest';

const store: Record<string, string> = {};
const localStorageStub = {
  getItem: (key: string) => (key in store ? store[key] : null),
  setItem: (key: string, value: string) => {
    store[key] = String(value);
  },
  removeItem: (key: string) => {
    delete store[key];
  },
  clear: () => {
    for (const key of Object.keys(store)) delete store[key];
  },
};

vi.stubGlobal('localStorage', localStorageStub);
vi.stubGlobal('window', { localStorage: localStorageStub });

import {
  ANSWERS_KEY_PREFIX,
  ATTEMPT_ID_KEY_PREFIX,
  DRAFT_KEY_PREFIX,
  RESULTS_KEY_PREFIX,
  clearAllForScene,
  clearJournal,
  hasLegacyQuizState,
  readDraftState,
  readJournal,
  readSubmittedState,
  writeJournal,
} from '@/lib/quiz/persistence';
import type { QuestionResult } from '@/lib/quiz/grading';

describe('what the browser keeps of quizzes', () => {
  beforeEach(() => {
    localStorageStub.clear();
    vi.stubGlobal('window', { localStorage: localStorageStub });
  });

  it('parses legacy answers and reviewed results, including an empty result list', () => {
    const results: QuestionResult[] = [
      { questionId: 'q1', correct: true, status: 'correct', earned: 1 },
    ];
    localStorageStub.setItem(ANSWERS_KEY_PREFIX + 's1', JSON.stringify({ q1: 'a' }));
    localStorageStub.setItem(RESULTS_KEY_PREFIX + 's1', JSON.stringify(results));
    expect(readSubmittedState('s1')).toEqual({
      kind: 'reviewing',
      answers: { q1: 'a' },
      results,
    });

    localStorageStub.setItem(RESULTS_KEY_PREFIX + 's1', '[]');
    expect(readSubmittedState('s1')).toEqual({
      kind: 'reviewing',
      answers: { q1: 'a' },
      results: [],
    });
  });

  it('parses a legacy draft and rejects corrupt JSON', () => {
    localStorageStub.setItem(DRAFT_KEY_PREFIX + 's1', JSON.stringify({ q1: 'draft' }));
    expect(readDraftState('s1')).toEqual({ q1: 'draft' });

    localStorageStub.setItem(DRAFT_KEY_PREFIX + 's1', '{corrupt');
    expect(readDraftState('s1')).toBeNull();
  });

  it('keeps the answers that were not sent, by course and page', () => {
    const journal = { attemptId: 'a', previous: null, answers: { q1: 'x' }, learnerKey: 'user:1' };
    writeJournal('c1', 's1', journal);
    expect(readJournal('c1', 's1')).toEqual(journal);
    expect(readJournal('c2', 's1')).toBeNull();
    clearJournal('c1', 's1');
    expect(store).toEqual({});
  });

  it('takes over the draft of the previous version, for its own course only', () => {
    localStorageStub.setItem(DRAFT_KEY_PREFIX + 's1', JSON.stringify({ q1: 'draft' }));
    localStorageStub.setItem(ATTEMPT_ID_KEY_PREFIX + 's1', 'quiz-attempt:c1:s1:user%3A1:retry:2');
    expect(readJournal('c2', 's1')).toBeNull();
    clearJournal('c2', 's1');
    expect(readJournal('c1', 's1')).toEqual({
      attemptId: 'quiz-attempt:c1:s1:user%3A1:retry:2',
      previous: null,
      answers: { q1: 'draft' },
      learnerKey: 'user:1',
    });
    clearJournal('c1', 's1');
    expect(store).toEqual({});
  });

  it.each(['{corrupt', '[]', '{"attemptId":"a","answers":{"q1":1}}'])('ignores %s', (raw) => {
    localStorageStub.setItem('quizJournal:c1:s1', raw);
    expect(readJournal('c1', 's1')).toBeNull();
  });

  it('detects an unscoped legacy attempt pointer even without answers', () => {
    localStorageStub.setItem(ATTEMPT_ID_KEY_PREFIX + 's1', 'legacy-attempt');
    expect(hasLegacyQuizState('s1')).toBe(true);
    expect(hasLegacyQuizState('s2')).toBe(false);
  });

  it('clears all legacy keys for only the requested scene', () => {
    for (const prefix of [
      DRAFT_KEY_PREFIX,
      ANSWERS_KEY_PREFIX,
      RESULTS_KEY_PREFIX,
      ATTEMPT_ID_KEY_PREFIX,
    ]) {
      localStorageStub.setItem(prefix + 's1', '{}');
      localStorageStub.setItem(prefix + 's2', '{}');
    }

    clearAllForScene('c1', 's1');

    expect(hasLegacyQuizState('s1')).toBe(false);
    expect(hasLegacyQuizState('s2')).toBe(true);
  });

  it('is SSR-safe', () => {
    vi.stubGlobal('window', undefined);
    expect(readSubmittedState('s1')).toBeNull();
    expect(readDraftState('s1')).toBeNull();
    expect(hasLegacyQuizState('s1')).toBe(false);
  });
});
