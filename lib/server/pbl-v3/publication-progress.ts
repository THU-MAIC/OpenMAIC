import { createCollectedMilestoneState } from '@/lib/pbl/v3/domain/orchestration/state';
import { InvalidEngineTransitionError } from '@/lib/pbl/v3/domain/orchestration/transition';
import type { PblSessionState } from '@/lib/pbl/v3/domain/orchestration/types';

/** The caller has matched the published task, workspace and decision identities.
 * Invalidate only current gates. The append-only history keeps its sequence. */
export function reviseLearningProgress(
  state: PblSessionState,
  impact: 'assessment' | 'decision',
): PblSessionState {
  const { milestoneId, milestoneIndex, stageIndex } = state.position;
  const progress = state.milestones[0];
  if (
    state.journey !== 'four-stage' ||
    state.milestones.length !== 1 ||
    milestoneIndex !== 0 ||
    !milestoneId ||
    progress?.milestoneId !== milestoneId ||
    !state.collected[milestoneId] ||
    ![0, 1, 2, 3].includes(stageIndex)
  )
    throw new InvalidEngineTransitionError('Expected a single four-stage project milestone.');

  const decisionChanged = impact === 'decision';
  const restart = decisionChanged ? 0 : 2;
  const collected = state.collected[milestoneId]!;
  if (
    !decisionChanged &&
    (stageIndex < restart ||
      (stageIndex === restart &&
        !collected.tests &&
        !collected.remediation &&
        !progress.evaluationIds.length))
  )
    return state;

  const revised = decisionChanged
    ? { ...createCollectedMilestoneState(), preserveExistingWork: true as const }
    : {
        ...collected,
        // A new test must not trigger the coder's opening or rewrite existing work.
        openedStages: collected.openedStages?.filter((index) => index <= restart),
        codeReviewCompleted: false,
        tests: null,
        remediation: null,
        quiz: null,
        recapCompleted: false,
        recapParticipated: false,
      };
  return {
    ...state,
    status: 'waiting_for_student',
    position: { milestoneId, milestoneIndex, stageIndex: restart },
    milestones: [
      {
        ...progress,
        status: 'active',
        stageIndex: restart,
        completedStageIndexes: progress.completedStageIndexes.filter((index) => index < restart),
        // lastImplementationTest can recover a verdict by ID even after tests is cleared.
        evaluationIds: [],
      },
    ],
    collected: { [milestoneId]: revised },
    decisionRevisions: decisionChanged ? {} : state.decisionRevisions,
  };
}
