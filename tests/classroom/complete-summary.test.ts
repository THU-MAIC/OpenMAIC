import { describe, it, expect } from 'vitest';
import { summarizeScenes } from '@/lib/classroom/complete-summary';
import type { QuizAttempt } from '@/lib/quiz/attempts';
import type { Scene } from '@/lib/types/stage';

function slide(id: string, order: number): Scene {
  return {
    id,
    stageId: 's1',
    type: 'slide',
    title: id,
    order,
    content: { type: 'slide', canvas: {} as never },
  };
}

function quizScene(id: string, order: number): Scene {
  return {
    id,
    stageId: 's1',
    type: 'quiz',
    title: id,
    order,
    content: { type: 'quiz', questions: [] },
  };
}

function interactive(id: string, order: number): Scene {
  return {
    id,
    stageId: 's1',
    type: 'interactive',
    title: id,
    order,
    content: { type: 'interactive', url: 'about:blank' },
  };
}

type Status = NonNullable<QuizAttempt['results']>[number]['status'];

function attempts(byPage: Record<string, Status[] | 'answering' | 'grading'>) {
  return new Map(
    Object.entries(byPage).map(([sceneId, marks]): [string, QuizAttempt] => [
      sceneId,
      {
        sceneId,
        attemptId: sceneId,
        answers: {},
        updatedAt: 1,
        ...(typeof marks === 'string'
          ? { phase: marks }
          : {
              phase: 'graded',
              results: marks.map((status, i) => ({ questionId: `${i}`, status, earned: 0 })),
            }),
      },
    ]),
  );
}

describe('summarizeScenes', () => {
  it('counts scenes by type and omits zeros', () => {
    const result = summarizeScenes(
      [slide('s1', 0), slide('s2', 1), interactive('i1', 2)],
      attempts({}),
    );
    expect(result.countsByType).toEqual({ slide: 2, interactive: 1 });
    expect(result.quiz).toBeNull();
  });

  it('counts every graded question, written answers too, but none left ungraded', () => {
    const scenes = [quizScene('q1', 0), quizScene('q2', 1), quizScene('q3', 2)];
    const result = summarizeScenes(
      scenes,
      attempts({
        q1: ['correct', 'ungraded'],
        q2: ['correct', 'incorrect'],
        q3: ['incorrect'],
      }),
    );
    expect(result).toEqual({
      countsByType: { quiz: 3 },
      quiz: { correct: 2, total: 4, pct: 50 },
      unattemptedQuizIds: [],
      firstWrongQuizId: 'q2',
    });
  });

  it('has no score when nothing could be graded', () => {
    const result = summarizeScenes([quizScene('q1', 0)], attempts({ q1: ['ungraded'] }));
    expect(result).toMatchObject({ quiz: null, unattemptedQuizIds: [], firstWrongQuizId: null });
  });

  it('counts a quiz nobody handed in as unattempted, not as wrong', () => {
    const scenes = [quizScene('q1', 0), quizScene('q2', 1), quizScene('q3', 2)];
    const result = summarizeScenes(scenes, attempts({ q2: 'answering', q3: 'grading' }));
    expect(result.quiz).toBeNull();
    expect(result.unattemptedQuizIds).toEqual(['q1', 'q2']);
    expect(result.firstWrongQuizId).toBeNull();
  });

  it('says nothing about quizzes whose attempts could not be read', () => {
    const result = summarizeScenes([quizScene('q1', 0)], undefined);
    expect(result).toMatchObject({ quiz: null, unattemptedQuizIds: [] });
  });
});
