import { applyQuizSnapshot, ensureAssessment } from '../kernel/proficiency';
import { appendProficiencyUpdatedRuntimeEvent } from '../kernel/runtime-events';
import type { PBLProjectV2, PriorQuizResult } from '../../types';

/** Both the SDK and the Runtime expose the latest attempt for each quiz. */
export function summarizeQuizAttempts(
  quizzes: readonly { id: string; title: string }[],
  attempts: ReadonlyMap<
    string,
    { phase: string; questions?: unknown[]; results?: { status: string }[] }
  >,
): PriorQuizResult[] {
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
