import {
  type StageDefinition,
  type ProjectDefinition,
} from '@/lib/pbl/v3/domain/project/project-schema';
import type { Study } from './store';

/** Report access follows the final committed project recap. */
export function canViewProjectReport(state: Study['state']): boolean {
  return state.status === 'completed';
}

/** The last recap ends the project instead of opening another step. */
export function isFinalProjectRecap(
  project: ProjectDefinition,
  position: { milestoneIndex: number; stageIndex: number },
  stage: StageDefinition,
): boolean {
  return (
    stage.kind === 'mentor_say' &&
    stage.agent === 'mentor' &&
    position.milestoneIndex === project.milestones.length - 1 &&
    position.stageIndex === project.milestones[position.milestoneIndex]!.stages.length - 1
  );
}
