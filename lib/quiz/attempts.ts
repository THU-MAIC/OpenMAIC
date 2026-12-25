/**
 * The learner's quiz attempts, which the Runtime keeps and marks
 * (`/v1/courses/{id}/quizzes`).
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type QuizAttempt,
  type QuizResult,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

export type { QuizAttempt, QuizResult };

export const quizRuntime: Pick<
  RuntimeClient,
  'listQuizAttempts' | 'putQuizDraft' | 'putQuizSubmission' | 'putQuizGrading'
> = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
});

/** The latest attempt at each quiz of a course, by page. None for a course that is not saved yet. */
export async function loadQuizAttempts(
  stageId: string,
  signal?: AbortSignal,
): Promise<Map<string, QuizAttempt>> {
  try {
    const { attempts } = await quizRuntime.listQuizAttempts({ id: stageId }, { signal });
    return new Map(attempts.map((attempt) => [attempt.sceneId, attempt]));
  } catch (error) {
    if (error instanceof RuntimeApiError && error.status === 404) return new Map();
    throw error;
  }
}

/** Points earned, out of those of the questions that were graded. */
export function quizScore(
  questions: readonly { id: string; points?: number }[],
  results: readonly QuizResult[],
): { earned: number; total: number } {
  const points = new Map(questions.map((question) => [question.id, question.points ?? 1]));
  let [earned, total] = [0, 0];
  for (const result of results) {
    if (result.status === 'ungraded') continue;
    earned += result.earned;
    total += points.get(result.questionId) ?? 0;
  }
  return { earned, total };
}
