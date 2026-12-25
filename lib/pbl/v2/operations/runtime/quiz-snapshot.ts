/**
 * PBL v2 — Pre-PBL quiz snapshot helpers.
 *
 * The adaptive proficiency engine's Stage 2 (`source: 'pre-play'`)
 * recalibration consumes the learner's prior-quiz results so the
 * Instructor starts with a more accurate proficiency tier than the
 * Planner-time static signals alone could produce.
 *
 * Quiz results live in the Runtime. The snapshot is built
 * on the client (in `hero.tsx` right before the GREETING request
 * fires) and **piggybacked** on the existing `/api/pbl/v2/open-task`
 * POST body as `priorQuizResults?: PriorQuizResult[]`. This avoids
 * introducing a new endpoint just for recalibration.
 *
 * Two pure helpers live here:
 *   - `buildQuizSnapshot(scenes)` — client-side, reads the learner's attempts
 *      and returns the aggregated `PriorQuizResult[]`.
 *   - `applyQuizSignalsToProject(project, results)` — server-side,
 *      folds the snapshot into `project.proficiencyAssessment`. Used
 *      by the `/api/pbl/v2/open-task` route handler.
 */

import { loadQuizAttempts } from '@/lib/quiz/attempts';
import type { Scene } from '@/lib/types/stage';
import { createLogger } from '@/lib/logger';
import { applyQuizSnapshot, ensureAssessment } from '../kernel/proficiency';
import { appendProficiencyUpdatedRuntimeEvent } from '../kernel/runtime-events';
import type { PBLProjectV2, PriorQuizResult } from '../../types';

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
  return quizzes.flatMap((scene) => {
    const attempt = attempts.get(scene.id);
    const results = attempt?.results ?? [];
    if (attempt?.phase !== 'graded' || results.length === 0) return [];
    const count = (status: string) => results.filter((result) => result.status === status).length;
    const [correct, incorrect] = [count('correct'), count('incorrect')];
    const scored = correct + incorrect;
    return [
      {
        sceneId: scene.id,
        sceneTitle: scene.title,
        totalQuestions: attempt.questions?.length ?? results.length,
        correctCount: correct,
        incorrectCount: incorrect,
        unscoredCount: results.length - scored,
        accuracy: scored === 0 ? null : correct / scored,
      },
    ];
  });
}

/** Server-side entry point: apply a freshly built quiz snapshot to
 *  the project's proficiency assessment. Mutates the assessment in
 *  place (and `project.proficiency` if the tier changes); returns
 *  the assessment after the update for caller logging. No-op when
 *  the snapshot is empty or no question was auto-graded. */
export function applyQuizSignalsToProject(
  project: PBLProjectV2,
  results: PriorQuizResult[],
): { updated: boolean; tierChanged: boolean } {
  if (!results || results.length === 0) {
    return { updated: false, tierChanged: false };
  }
  const before = ensureAssessment(project);
  const next = applyQuizSnapshot(before, results);
  if (next === before) {
    // applyQuizSnapshot returns the same reference when no scored
    // questions were present.
    return { updated: false, tierChanged: false };
  }
  project.proficiencyAssessment = next;
  const tierChanged = next.tier !== before.tier;
  if (tierChanged) {
    project.proficiency = next.tier;
  }
  appendProficiencyUpdatedRuntimeEvent(project);
  project.updatedAt = next.lastUpdatedAt;
  return { updated: true, tierChanged };
}
