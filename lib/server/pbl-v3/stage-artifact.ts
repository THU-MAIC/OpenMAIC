import 'server-only';
import { createHash } from 'node:crypto';
import { currentMilestone } from '@/lib/pbl/v3/domain/orchestration/state';
import type { PblSessionState } from '@/lib/pbl/v3/domain/orchestration/types';
import type { StageDefinition } from '@/lib/pbl/v3/domain/project/project-schema';
import type { InstalledProject } from './catalog';

export type ProduceStage = Extract<StageDefinition, { kind: 'produce' }>;

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** What `PLAN.md` holds when a plan step begins: the last accepted plan, or the starter file. */
export function planBaseline(project: InstalledProject, state: PblSessionState): string {
  const previous = project.definition.milestones[state.position.milestoneIndex - 1];
  return (
    (previous && state.collected[previous.id]?.plan?.contentHash) ??
    digest(project.files['PLAN.md'] ?? '')
  );
}

/** Reaccepting a plan also snapshots earlier code. Compare that code to the starter,
 * not the newly accepted plan, and never count the provided UI or server as learner work. */
export function existingImplementationPaths(
  project: InstalledProject,
  files: Record<string, string>,
) {
  return Object.keys(files).filter(
    (path) =>
      path !== 'PLAN.md' &&
      !project.definition.protectedPaths.includes(path) &&
      files[path]!.trim().length > 0 &&
      files[path] !== project.files[path],
  );
}

/**
 * The saved files hold work for this step: they are no longer what the step started from.
 *
 * This is read from the files themselves, never from a record of who saved what. It is the one
 * fact behind every host decision about "the work exists": whether the opening still owes it,
 * whether the step opens, whether a reply may name the exit, whether a restored workspace
 * still has it, and (with the same baseline, in `assertArtifactExit`) whether the exit accepts.
 * So a step is never opened on files its exit would refuse as unchanged, a file the learner
 * saved counts like one the tutor wrote, and a restored workspace is judged by what it holds.
 *
 * A plan step needs only `PLAN.md`; a code step needs every project file and their fingerprint.
 */
export function stageArtifactOnDisk(
  project: InstalledProject,
  state: PblSessionState,
  stage: ProduceStage,
  snapshot: { files: Record<string, string>; fingerprint: string },
): boolean {
  const { files, fingerprint } = snapshot;
  if (stage.writes === 'plan') {
    const plan = files['PLAN.md'] ?? '';
    return !!plan.trim() && digest(plan) !== planBaseline(project, state);
  }
  const collected = state.collected[currentMilestone(project.definition, state)!.id]!;
  if (collected.preserveExistingWork) return existingImplementationPaths(project, files).length > 0;
  return (
    Object.entries(files).some(([path, text]) => path !== 'PLAN.md' && text.trim().length > 0) &&
    collected.plan?.workspaceRevisionId !== fingerprint
  );
}
