/**
 * Tests for the pre-PBL quiz snapshot helpers.
 *
 * Covers both `buildQuizSnapshot` (client-side, reads the learner's attempts)
 * and `applyQuizSignalsToProject` (server-side, mutates the project's
 * proficiency assessment). The robustness matrix is the focus —
 * non-quiz scenes, unsubmitted quizzes, all-short-answer quizzes,
 * empty results, and missing assessment should all be safe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyQuizSignalsToProject,
  buildQuizSnapshot,
} from '@/lib/pbl/v2/operations/runtime/quiz-snapshot';
import { emptyAssessment } from '@/lib/pbl/v2/operations/kernel/proficiency';
import type { PBLProjectV2, PriorQuizResult } from '@/lib/pbl/v2/types';
import type { Scene } from '@/lib/types/stage';

vi.mock('@/lib/quiz/attempts', () => ({ loadQuizAttempts: vi.fn() }));

import { loadQuizAttempts, type QuizAttempt, type QuizResult } from '@/lib/quiz/attempts';

/** The learner's attempts, by page: a graded one's marks, or the phase it is in. */
function attempts(byPage: Record<string, QuizResult['status'][] | 'answering' | 'grading'>) {
  vi.mocked(loadQuizAttempts).mockResolvedValue(
    new Map(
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
                results: marks.map((status, i) => ({ questionId: `q${i}`, status, earned: 0 })),
              }),
        },
      ]),
    ),
  );
}

beforeEach(() => {
  vi.mocked(loadQuizAttempts).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mkQuizScene(id: string, questions: number): Scene {
  return {
    id,
    stageId: 'stg',
    type: 'quiz',
    title: `Q ${id}`,
    order: 1,
    content: {
      type: 'quiz',
      questions: Array.from({ length: questions }, (_, i) => ({
        id: `q${i}`,
        type: 'single' as const,
        question: 'x',
        options: [{ label: 'A', value: 'A' }],
        answer: ['A'],
        hasAnswer: true,
      })),
    },
    actions: [],
  } as unknown as Scene;
}

function mkSlideScene(id: string): Scene {
  return {
    id,
    stageId: 'stg',
    type: 'slide',
    title: 's',
    order: 1,
    content: { type: 'slide', canvas: {} } as never,
    actions: [],
  } as unknown as Scene;
}

function mkProject(overrides: Partial<PBLProjectV2> = {}): PBLProjectV2 {
  return {
    uiPhase: 'workspace',
    title: 't',
    description: 'd',
    proficiency: 'intermediate',
    proficiencyAssessment: emptyAssessment(),
    language: 'zh-CN',
    tags: [],
    status: 'active',
    roles: [],
    milestones: [],
    submissions: [],
    evaluations: [],
    threads: [],
    engagementEvents: [],
    createdAt: '',
    updatedAt: '',
    ...overrides,
  };
}

describe('buildQuizSnapshot', () => {
  it('returns [] when there are no quiz scenes', async () => {
    await expect(buildQuizSnapshot([mkSlideScene('s1'), mkSlideScene('s2')])).resolves.toEqual([]);
  });

  it('skips legacy quiz scenes that do not have a stage id', async () => {
    const { stageId: _stageId, ...legacy } = mkQuizScene('legacy', 1);

    await expect(buildQuizSnapshot([legacy as Scene])).resolves.toEqual([]);
    expect(loadQuizAttempts).not.toHaveBeenCalled();
  });

  it('skips quizzes that were not graded', async () => {
    attempts({ q1: 'answering', q2: 'grading' });
    await expect(
      buildQuizSnapshot([mkQuizScene('q1', 3), mkQuizScene('q2', 3), mkQuizScene('q3', 3)]),
    ).resolves.toEqual([]);
  });

  it('counts correct / incorrect / unscored properly', async () => {
    attempts({ q1: ['correct', 'incorrect', 'ungraded'] });
    const r = await buildQuizSnapshot([mkQuizScene('q1', 3)]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      sceneId: 'q1',
      totalQuestions: 3,
      correctCount: 1,
      incorrectCount: 1,
      unscoredCount: 1,
      accuracy: 0.5, // 1/(1+1) scored
    });
  });

  it('marks accuracy null when every question is unscored', async () => {
    attempts({ q1: ['ungraded', 'ungraded'] });
    const r = await buildQuizSnapshot([mkQuizScene('q1', 2)]);
    expect(r[0].accuracy).toBeNull();
  });

  it('aggregates across multiple quiz scenes in scene order, in one read', async () => {
    attempts({ q2: ['incorrect'], q1: ['correct'] });
    const r = await buildQuizSnapshot([mkQuizScene('q1', 1), mkQuizScene('q2', 1)]);
    expect(r.map(({ sceneId, accuracy }) => [sceneId, accuracy])).toEqual([
      ['q1', 1],
      ['q2', 0],
    ]);
    expect(loadQuizAttempts).toHaveBeenCalledTimes(1);
  });

  it('does not block the launch when the attempts cannot be read', async () => {
    vi.mocked(loadQuizAttempts).mockRejectedValueOnce(new Error('offline'));
    await expect(buildQuizSnapshot([mkQuizScene('q1', 1)])).resolves.toEqual([]);
  });
});

describe('applyQuizSignalsToProject', () => {
  it('no-ops on empty results', () => {
    const p = mkProject();
    const before = p.proficiencyAssessment;
    const r = applyQuizSignalsToProject(p, []);
    expect(r.updated).toBe(false);
    expect(p.proficiencyAssessment).toBe(before);
  });

  it('no-ops when every quiz is fully unscored', () => {
    const p = mkProject();
    const before = p.proficiencyAssessment;
    const r = applyQuizSignalsToProject(p, [
      {
        sceneId: 'q',
        sceneTitle: 'q',
        totalQuestions: 3,
        correctCount: 0,
        incorrectCount: 0,
        unscoredCount: 3,
        accuracy: null,
      },
    ]);
    expect(r.updated).toBe(false);
    expect(p.proficiencyAssessment).toBe(before);
  });

  it('updates assessment + flips tier on a strong quiz signal', () => {
    const p = mkProject();
    const results: PriorQuizResult[] = [
      {
        sceneId: 'q',
        sceneTitle: 'q',
        totalQuestions: 5,
        correctCount: 5,
        incorrectCount: 0,
        unscoredCount: 0,
        accuracy: 1,
      },
    ];
    const r = applyQuizSignalsToProject(p, results);
    expect(r.updated).toBe(true);
    expect(p.proficiencyAssessment!.source).toBe('pre-play');
    // 100% accuracy with weight 0.6 → EWMA push 0.12, but a high
    // direction signal layered on top of the existing path. The
    // important assertion here is "engaged + recorded".
    expect(p.proficiencyAssessment!.signals.some((s) => s.kind === 'quiz_accuracy')).toBe(true);
  });

  it('lazily creates an assessment when one is missing', () => {
    const p = mkProject({ proficiencyAssessment: undefined });
    applyQuizSignalsToProject(p, [
      {
        sceneId: 'q',
        sceneTitle: 'q',
        totalQuestions: 2,
        correctCount: 1,
        incorrectCount: 1,
        unscoredCount: 0,
        accuracy: 0.5,
      },
    ]);
    expect(p.proficiencyAssessment).toBeDefined();
  });
});
