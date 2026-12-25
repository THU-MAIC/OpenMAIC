import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  passedImplementationRevision,
  recordArtifact,
} from '@/lib/pbl/v3/domain/orchestration/transition';
import { sandboxConflict } from '@/lib/sandbox/errors';
import { currentMilestone } from '@/lib/pbl/v3/domain/orchestration/state';
import type { InstalledProject } from './catalog';
import { isBuilt } from './compilation';
import { assertLearningPlan } from './plan';
import { digest } from './runtime';
import { planBaseline, type ProduceStage } from './stage-artifact';
import type { LearningStore, Study } from './store';

/**
 * The learner leaves a plan or code step by accepting the version on disk. Everything checked
 * here is a fact the host reads itself from the saved files and its own records; nothing is
 * taken from what a model or a chat message claims.
 */
export async function assertArtifactExit(
  store: LearningStore,
  row: Study,
  project: InstalledProject,
  stage: ProduceStage,
  snapshot: { files: Record<string, string>; fingerprint: string },
) {
  const { files, fingerprint } = snapshot;
  const milestone = currentMilestone(project.definition, row.state)!;
  const collected = row.state.collected[milestone.id]!;
  const plan = files['PLAN.md'] ?? '';
  if (stage.writes === 'plan') {
    if (!plan.trim())
      throw sandboxConflict(
        'PLAN.md must contain the learner’s plan.',
        'PBL_EXIT_ARTIFACT_UNCHANGED',
      );
    if (digest(plan) === planBaseline(project, row.state))
      throw sandboxConflict(
        'PLAN.md has no plan for this stage yet.',
        'PBL_EXIT_ARTIFACT_UNCHANGED',
      );
    await assertLearningPlan(store, row, plan, true);
    return;
  }
  if (!Object.entries(files).some(([path, text]) => path !== 'PLAN.md' && text.trim()))
    throw sandboxConflict('No code artifact exists.', 'PBL_EXIT_ARTIFACT_UNCHANGED');
  // Coding implements the accepted plan. A different plan is a different agreement.
  if (collected.plan && collected.plan.contentHash !== digest(plan))
    throw sandboxConflict(
      'Restore the approved PLAN.md before continuing to tests.',
      'PBL_EXIT_PLAN_CHANGED',
    );
  if (row.state.journey === 'four-stage') {
    if (passedImplementationRevision(collected) !== fingerprint)
      throw sandboxConflict('Test the current files before continuing.', 'PBL_EXIT_TESTS_STALE');
    return;
  }
  if (collected.plan?.workspaceRevisionId === fingerprint)
    throw sandboxConflict(
      'The code has not changed since the plan was approved.',
      'PBL_EXIT_ARTIFACT_UNCHANGED',
    );
  if (!(await isBuilt(store, row, fingerprint)))
    throw sandboxConflict(
      'Build the current files successfully before continuing to tests.',
      'PBL_EXIT_BUILD_REQUIRED',
    );
}

/** Capture the PLAN being approved or the implementation being formally tested. */
export async function recordStageArtifact(
  store: LearningStore,
  row: Study,
  project: InstalledProject,
  stage: ProduceStage,
  { files, fingerprint }: { files: Record<string, string>; fingerprint: string },
) {
  const milestoneId = row.state.position.milestoneId!;
  const metadata = {
    id: randomUUID(),
    milestoneId,
    revision: (row.state.collected[milestoneId]![stage.writes]?.revision ?? -1) + 1,
    workspaceRevisionId: fingerprint,
  };
  if (stage.writes === 'plan') {
    const content = files['PLAN.md']!;
    return recordArtifact(
      project.definition,
      row.state,
      {
        ...metadata,
        kind: 'plan',
        contentHash: digest(content),
        contentLength: content.length,
      },
      { evidence: { content } },
    );
  }
  const previous =
    (
      await store.pool.query<{ detail: { files: Record<string, string> } }>(
        "SELECT detail FROM pbl_v3_evidence WHERE study_id=$1 AND kind='artifact' AND detail->>'artifactKind'='code' ORDER BY id DESC LIMIT 1",
        [row.id],
      )
    ).rows[0]?.detail.files ?? project.files;
  const changedPaths = [...new Set([...Object.keys(previous), ...Object.keys(files)])].filter(
    (path) => path !== 'PLAN.md' && previous[path] !== files[path],
  );
  return recordArtifact(
    project.definition,
    row.state,
    {
      ...metadata,
      kind: 'code',
      value:
        row.state.journey === 'four-stage'
          ? 'Sandbox files submitted for testing'
          : 'Reviewed sandbox files',
    },
    { evidence: { changedPaths } },
  );
}
