import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/quiz/attempts', () => ({ loadQuizAttempts: vi.fn() }));

import {
  buildQuizResultsForStoreState,
  didActiveSceneRemainUnchanged,
} from '@/lib/chat/quiz-results-for-store-state';
import { loadQuizAttempts, type QuizAttempt } from '@/lib/quiz/attempts';

const attempt = (over: Partial<QuizAttempt>) =>
  vi.mocked(loadQuizAttempts).mockResolvedValue(
    new Map([
      [
        'quiz-1',
        {
          sceneId: 'quiz-1',
          attemptId: 'a',
          phase: 'graded',
          answers: { q1: 'A' },
          updatedAt: 1,
          ...over,
        },
      ],
    ]),
  );

const build = () =>
  buildQuizResultsForStoreState([{ id: 'quiz-1', type: 'quiz', stageId: 'stage-1' }], 'quiz-1');

describe('quiz results for chat store state', () => {
  beforeEach(() => {
    vi.mocked(loadQuizAttempts).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives the graded results of the quiz on screen, a failed grading as such', async () => {
    attempt({
      results: [
        { questionId: 'q1', status: 'correct', earned: 1, comment: 'Good.' },
        { questionId: 'q2', status: 'ungraded', earned: 0, errorCode: 'PROVIDER_AUTH_FAILED' },
      ],
    });
    await expect(build()).resolves.toEqual({
      sceneId: 'quiz-1',
      answers: { q1: 'A' },
      results: [
        { questionId: 'q1', correct: true, status: 'correct', earned: 1, aiComment: 'Good.' },
        { questionId: 'q2', correct: null, status: 'ungraded', earned: 0 },
      ],
    });
    expect(loadQuizAttempts).toHaveBeenCalledWith('stage-1', expect.any(AbortSignal));
  });

  it.each([{ results: [] }, { phase: 'answering' as const }, { phase: 'grading' as const }])(
    'says nothing for %o',
    async (over) => {
      attempt(over);
      await expect(build()).resolves.toBeUndefined();
    },
  );

  it('sends the message without them when they cannot be read', async () => {
    vi.mocked(loadQuizAttempts).mockRejectedValue(new Error('offline'));
    await expect(build()).resolves.toBeUndefined();
  });

  it('retains quiz results when the active scene object was reallocated in place', () => {
    // A store update may replace the scene object (same id) during the async
    // quiz read; the learner never left the scene, so their graded answers
    // must still reach the outgoing request. The scene ID is the boundary.
    const before = {
      id: 'quiz-1',
      type: 'quiz',
      stageId: 'stage-1',
      content: { questions: ['old'] },
    };
    const after = { ...before, content: { questions: ['new'] } };

    expect(didActiveSceneRemainUnchanged([before], 'quiz-1', [after], 'quiz-1')).toBe(true);
  });

  it('rejects quiz results when the active scene left the deck during the read', () => {
    const before = { id: 'quiz-1', type: 'quiz', stageId: 'stage-1', content: {} };

    expect(didActiveSceneRemainUnchanged([before], 'quiz-1', [], 'quiz-1')).toBe(false);
  });

  it('retains quiz results when unrelated scenes changed during the read', () => {
    const quiz = {
      id: 'quiz-1',
      type: 'quiz',
      stageId: 'stage-1',
      content: { questions: ['same'] },
    };
    const editedSlide = { id: 'slide-1', title: 'edited' };

    expect(
      didActiveSceneRemainUnchanged(
        [quiz, { id: 'slide-1' }],
        'quiz-1',
        [quiz, editedSlide],
        'quiz-1',
      ),
    ).toBe(true);
  });
});
