/**
 * PBL v2 — Pre-PBL quiz snapshot helpers.
 *
 * The adaptive proficiency engine's Stage 2 (`source: 'pre-play'`)
 * recalibration consumes the learner's prior-quiz results so the
 * Instructor starts with a more accurate proficiency tier than the
 * Planner-time static signals alone could produce.
 *
 * The browser path reads the learner's attempts from the Runtime. Guided
 * studies read the same records on the server. Both use quiz-signals.ts.
 */

import { loadQuizAttempts } from '@/lib/quiz/attempts';
import type { Scene } from '@/lib/types/stage';
import { createLogger } from '@/lib/logger';
import type { PriorQuizResult } from '../../types';
import { summarizeQuizAttempts } from './quiz-signals';

const log = createLogger('PBLQuizSnapshot');

/** Build a `PriorQuizResult[]` from the scenes preceding the PBL scene, from
 *  the learner's latest attempts as the Runtime graded them.
 *
 *  - Only graded quizzes contribute; drafts and never-opened quizzes do not
 *    move the signal.
 *  - A question that was not graded is counted as `unscoredCount` rather than
 *    wrong — the engine excludes it from the accuracy denominator. */
export async function buildQuizSnapshot(scenesBeforePbl: Scene[]): Promise<PriorQuizResult[]> {
  const quizzes = scenesBeforePbl.filter((scene) => scene.type === 'quiz');
  const stageId = quizzes.find((scene) => scene.stageId)?.stageId;
  if (!stageId) return [];
  let attempts: Awaited<ReturnType<typeof loadQuizAttempts>>;
  try {
    attempts = await loadQuizAttempts(stageId);
  } catch (error) {
    log.warn('Failed to load the quiz snapshot:', error);
    return [];
  }
  return summarizeQuizAttempts(quizzes, attempts);
}

export { applyQuizSignalsToProject } from './quiz-signals';
