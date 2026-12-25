import { isDeepStrictEqual } from 'node:util';
import type { CompleteProjectSource } from './generation/source';

// The authoring compiler separates the standalone frontend and its browser
// checks from the learning contract. Compare inputs, never classify JS or CSS.
export function publicationImpact(before: CompleteProjectSource, after: CompleteProjectSource) {
  const workspace = (source: CompleteProjectSource) => {
    const { application, starter } = source.application;
    const files = { ...starter };
    delete files[application.frontendPath];
    return {
      profile: source.design.profile,
      model: source.design.model,
      milestone: source.lesson.milestones[0]!.id,
      editable: Object.keys(source.assessment.checks[0]!.references[0]!.files).sort(),
      files,
      application,
    };
  };
  if (!isDeepStrictEqual(workspace(before), workspace(after))) return 'incompatible';
  const requirements = (source: CompleteProjectSource) => {
    const { cases: _cases, ...task } = source.design.behaviors[0]!;
    return { task, outcome: source.design.outcome, lesson: source.lesson };
  };
  if (!isDeepStrictEqual(requirements(before), requirements(after))) return 'decision';
  if (
    before.assessment.checks[0]!.check !== after.assessment.checks[0]!.check ||
    !isDeepStrictEqual(before.design.behaviors[0]!.cases, after.design.behaviors[0]!.cases)
  )
    return 'assessment';
  // Private reference solutions and browser probes never grade the learner.
  return 'preview';
}
