import { loadQuizAttempts, type QuizAttempt } from '@/lib/quiz/attempts';
import type { StatelessChatRequest } from '@/lib/types/chat';
import { createLogger } from '@/lib/logger';

const log = createLogger('ChatQuizContext');
const QUIZ_CONTEXT_TIMEOUT_MS = 1500;

export type QuizResultsForStoreState = NonNullable<
  StatelessChatRequest['storeState']['quizResults']
>;

export function didActiveSceneRemainUnchanged(
  scenesBefore: readonly { id: string }[],
  currentSceneIdBefore: string | null,
  scenesAfter: readonly { id: string }[],
  currentSceneIdAfter: string | null,
): boolean {
  // Identity comparison would be stricter than the intent (don't leak a stale
  // scene's results into the NEXT scene's request): a store update may
  // reallocate the scene object during the async quiz read while the learner
  // never left the scene, and dropping their graded answers for that turn
  // degrades the reply for no safety gain. The scene id is the boundary.
  if (!currentSceneIdBefore || currentSceneIdAfter !== currentSceneIdBefore) return false;
  return (
    scenesBefore.some((scene) => scene.id === currentSceneIdBefore) &&
    scenesAfter.some((scene) => scene.id === currentSceneIdAfter)
  );
}

/**
 * Hydrate graded quiz context for chat. An empty result list still marks the
 * QuizView as reviewed, but carries no feedback that the agent can use.
 */
export async function buildQuizResultsForStoreState(
  scenes: { id: string; type?: string; stageId?: string }[],
  currentSceneId: string | null,
): Promise<QuizResultsForStoreState | undefined> {
  if (!currentSceneId) return undefined;
  const scene = scenes.find((candidate) => candidate.id === currentSceneId);
  if (!scene || scene.type !== 'quiz' || !scene.stageId) return undefined;
  let attempt: QuizAttempt | undefined;
  try {
    const signal = AbortSignal.timeout(QUIZ_CONTEXT_TIMEOUT_MS);
    attempt = (await loadQuizAttempts(scene.stageId, signal)).get(currentSceneId);
  } catch (error) {
    log.warn('Failed to load quiz context:', error);
    return undefined;
  }
  if (attempt?.phase !== 'graded' || !attempt.results?.length) return undefined;
  return {
    sceneId: currentSceneId,
    answers: attempt.answers,
    results: attempt.results.map(({ questionId, status, earned, comment }) => ({
      questionId,
      correct: status === 'ungraded' ? null : status === 'correct',
      status,
      earned,
      ...(comment === undefined ? {} : { aiComment: comment }),
    })),
  };
}
