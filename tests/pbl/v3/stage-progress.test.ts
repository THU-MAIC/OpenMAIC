import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { canViewProjectReport, isFinalProjectRecap } from '@/lib/server/pbl-v3/stage-progress';
import {
  allowedStudentActions,
  startOrchestration,
} from '@/lib/pbl/v3/domain/orchestration/transition';

const project = installedProject({ id: 'greeting-python', version: '1.0.0' }).definition;
const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' }).definition;

describe('project report boundary', () => {
  it('opens only after the final project completion, not a milestone or recap flag', () => {
    const state = startOrchestration(lab).state;
    expect(canViewProjectReport(state)).toBe(false);
    for (const progress of state.milestones) progress.status = 'completed';
    for (const collected of Object.values(state.collected)) collected.recapCompleted = true;
    expect(canViewProjectReport(state)).toBe(false);
    state.status = 'completed';
    expect(canViewProjectReport(state)).toBe(true);
  });
});

describe('the recap that ends the project', () => {
  it('is the last step of the last milestone, and no other step', () => {
    const final = lab.milestones.flatMap((milestone, milestoneIndex) =>
      milestone.stages.flatMap((stage, stageIndex) =>
        isFinalProjectRecap(lab, { milestoneIndex, stageIndex }, stage)
          ? [`${milestone.id}:${stageIndex}`]
          : [],
      ),
    );
    expect(final).toEqual([
      `${lab.milestones.at(-1)!.id}:${lab.milestones.at(-1)!.stages.length - 1}`,
    ]);
    expect(lab.milestones).toHaveLength(2);
  });

  it('is the only recap of a single-milestone project', () => {
    const stages = project.milestones[0]!.stages;
    expect(
      stages.map((stage, stageIndex) =>
        isFinalProjectRecap(project, { milestoneIndex: 0, stageIndex }, stage),
      ),
    ).toEqual([false, false, false, false, false, false, true]);
  });

  it('is decided by the step as well as its position', () => {
    const last = lab.milestones.length - 1;
    const stages = lab.milestones[last]!.stages;
    const position = { milestoneIndex: last, stageIndex: stages.length - 1 };
    expect(isFinalProjectRecap(lab, position, stages.at(-1)!)).toBe(true);
    // The teaching step is a tutor's step too, but it does not end a project.
    expect(isFinalProjectRecap(lab, position, stages[0]!)).toBe(false);
    expect(isFinalProjectRecap(lab, position, stages[5]!)).toBe(false);
  });
});

describe('decision progression', () => {
  it('offers decision progression only after every required decision is submitted', () => {
    const state = startOrchestration(project).state;
    state.position.stageIndex = 1;
    expect(allowedStudentActions(project, state)).not.toContain('next');
    state.collected.greeting!.decisions = [{ id: 'format', chosen: 'format', revision: 0 }];
    expect(allowedStudentActions(project, state)).toContain('next');
  });
});
