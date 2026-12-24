import { allowedStudentActions } from './domain/orchestration/transition';
import type { ProjectDefinition, StageDefinition } from './domain/project/project-schema';
import type { PblSessionState } from './domain/orchestration/types';

/** The learning view and Agent guidance expose the same committed transition gates. */
export function learnerActions(input: {
  definition: ProjectDefinition;
  state: PblSessionState;
  stage: StageDefinition;
  evaluation: unknown;
  buildAvailable: boolean;
  decisionStageStarted?: boolean;
  applicationEvidenceCase?: string;
}): string[] {
  const { definition, state, stage } = input;
  const actions: string[] = [...allowedStudentActions(definition, state, input)];
  if (
    actions.includes('edit') &&
    stage.kind === 'produce' &&
    stage.writes === 'code' &&
    input.buildAvailable
  )
    actions.push('compile');
  // A running build or test owns the workspace until its result is collected.
  return input.evaluation ? actions.filter((action) => action !== 'next') : actions;
}
