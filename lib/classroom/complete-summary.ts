import type { QuizAttempt } from '@/lib/quiz/attempts';
import type { Scene, SceneType } from '@/lib/types/stage';

export interface CompleteSummary {
  countsByType: Partial<Record<SceneType, number>>;
  /** Graded questions only; null when nothing has been graded. */
  quiz: { correct: number; total: number; pct: number } | null;
  /** Quiz pages not yet submitted, in deck order. They do not count against a score. */
  unattemptedQuizIds: string[];
  /** The first quiz page with a wrong answer. */
  firstWrongQuizId: string | null;
}

/**
 * What the end of a course shows. `attempts` are the learner's latest, by page,
 * and undefined when they could not be read: then nothing is said about quizzes.
 * A question the model did not grade is neither right nor wrong.
 */
export function summarizeScenes(
  scenes: readonly Scene[],
  attempts: ReadonlyMap<string, QuizAttempt> | undefined,
): CompleteSummary {
  const countsByType: Partial<Record<SceneType, number>> = {};
  let correct = 0;
  let total = 0;
  const unattemptedQuizIds: string[] = [];
  let firstWrongQuizId: string | null = null;
  for (const scene of scenes) {
    countsByType[scene.type] = (countsByType[scene.type] ?? 0) + 1;
    if (scene.type !== 'quiz' || !attempts) continue;
    const attempt = attempts.get(scene.id);
    if (!attempt || attempt.phase === 'answering') {
      unattemptedQuizIds.push(scene.id);
      continue;
    }
    for (const { status } of attempt.results ?? []) {
      if (status === 'ungraded') continue;
      total += 1;
      if (status === 'correct') correct += 1;
      else firstWrongQuizId ??= scene.id;
    }
  }
  const quiz = total > 0 ? { correct, total, pct: Math.round((correct / total) * 100) } : null;
  return { countsByType, quiz, unattemptedQuizIds, firstWrongQuizId };
}
