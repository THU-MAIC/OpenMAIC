/**
 * PBL v2 — Pre-PBL quiz snapshot helpers.
 *
 * The adaptive proficiency engine's Stage 2 (`source: 'pre-play'`)
 * recalibration consumes the learner's prior-quiz results so the
 * Instructor starts with a more accurate proficiency tier than the
 * Planner-time static signals alone could produce.
 *
 * Build the snapshot in the browser when entering a lesson. The server
 * applies it through quiz-signals.ts, which has no browser-store imports.
 */

import { loadQuizAttemptState, type QuizAttemptState } from '@/lib/quiz/runtime';
import type { Scene } from '@/lib/types/stage';
import { createLogger } from '@/lib/logger';
import type { PriorQuizResult } from '../../types';

const log = createLogger('PBLQuizSnapshot');

/** Build a `PriorQuizResult[]` from the scenes preceding the PBL
 *  scene. Reads the current learner's RuntimeStore partition.
 *
 *  - Only scenes the learner has actually submitted contribute;
 *    drafts/submissions without review and never-opened quizzes do
 *    not move the signal.
 *  - Short-answer questions without `hasAnswer` are counted as
 *    `unscoredCount` rather than wrong — the engine excludes them
 *    from the accuracy denominator. */
export async function buildQuizSnapshot(scenesBeforePbl: Scene[]): Promise<PriorQuizResult[]> {
  const out: PriorQuizResult[] = [];
  for (const scene of scenesBeforePbl) {
    if (scene.type !== 'quiz' || scene.content.type !== 'quiz' || !scene.stageId) continue;
    let state: QuizAttemptState | undefined;
    try {
      ({ state } = await loadQuizAttemptState({ stageId: scene.stageId, sceneId: scene.id }));
    } catch (error) {
      log.warn(`Failed to load quiz snapshot for scene ${scene.id}:`, error);
      continue;
    }
    if (state?.phase !== 'reviewed') continue;
    // `reviewed` means the learner has submitted AND seen the
    // graded results — that's the only case where we have a
    // trustworthy correctness signal.
    const questions = scene.content.questions ?? [];
    if (questions.length === 0) continue;

    let correct = 0;
    let incorrect = 0;
    let unscored = 0;
    for (const r of state.results ?? []) {
      // `correct === null` for short-answer / non-auto-gradable
      // questions: count as unscored, do not penalise.
      if (r.correct === null) {
        unscored++;
      } else if (r.correct) {
        correct++;
      } else {
        incorrect++;
      }
    }
    const scored = correct + incorrect;
    const accuracy = scored === 0 ? null : correct / scored;
    out.push({
      sceneId: scene.id,
      sceneTitle: scene.title,
      totalQuestions: questions.length,
      correctCount: correct,
      incorrectCount: incorrect,
      unscoredCount: unscored,
      accuracy,
    });
  }
  return out;
}

export { applyQuizSignalsToProject } from './quiz-signals';
