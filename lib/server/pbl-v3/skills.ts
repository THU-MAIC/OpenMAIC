import 'server-only';
import { teachingSections } from './teaching-sections';
import type { StageDefinition } from '@/lib/pbl/v3/domain/project/project-schema';

const sections = {
  ...teachingSections,
  recap: {
    'A-evidence.md':
      'Review the recorded decisions and reasons, plan, implementation, tests and quiz for this milestone. Distinguish current results from historical versions and environment failures from learner mistakes. Identify gaps in the record and avoid inventing achievements or judging the learner.',
    'B-reflect.md':
      'Invite the learner to describe one real trade-off, correction or difficulty in their work. Ground the question in a saved decision, file, test or quiz result. Connect their response to that evidence and suggest a practical next step.',
  },
};

/**
 * Step guidance for a built-in sample project; course packages bring their own. Tests and the
 * quiz have none: the platform Skill for a check covers them.
 */
export function stageSkill(stage: StageDefinition, fourStage = false) {
  const kind =
    stage.kind === 'produce'
      ? stage.writes === 'plan'
        ? 'plan'
        : 'code'
      : stage.kind === 'dialogue'
        ? 'decision'
        : stage.kind !== 'mentor_say'
          ? null
          : stage.agent === 'mentor' && stage.skill === 'recap'
            ? 'recap'
            : 'teaching';
  return {
    root: '',
    sections: kind
      ? Object.entries<string>(
          fourStage && stage.kind === 'dialogue'
            ? { ...sections.teaching, ...sections.decision }
            : sections[kind],
        ).map(([name, text]) => ({ name, text }))
      : [],
  };
}
