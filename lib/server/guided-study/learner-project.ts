import { pick } from 'lodash';
import {
  buildGoalCoverage,
  scenarioActGoalsScaffold,
  type ReportProject,
} from '@/lib/pbl/v2/operations/runtime/completion-stats';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';

/** A snapshot is a rendering of the lesson, not a copy of the teaching
 * checkpoint. Select the fields the learner sees so new instructions and
 * private observations do not become public by default. */
export function learnerProject(project: PBLProjectV2): ReportProject {
  const { scenario, pendingTaskCompletion: pending } = project;
  // A completed role-play without scored act goals still has a read-only review.
  const showGoals = scenario && project.status === 'completed' && !buildGoalCoverage(project);
  return {
    ...pick(
      project,
      'title',
      'description',
      'learningObjective',
      'gains',
      'tags',
      'language',
      'schemaVersion',
      'uiPhase',
      'status',
      'createdAt',
      'updatedAt',
      'runtimeResetEpoch',
      'pendingHandover',
    ),
    proficiency: '',
    ...(showGoals && { goalScaffold: scenarioActGoalsScaffold(project) }),
    roles: project.roles.map((role) => pick(role, 'id', 'type', 'name', 'description')),
    scenario: scenario && {
      ...pick(scenario, 'setting', 'sceneVisual', 'goal', 'rules', 'learnerRole'),
      characters: scenario.characters.map((c) =>
        pick(c, 'id', 'name', 'persona', 'situation', 'avatar'),
      ),
    },
    milestones: project.milestones.map((m) => ({
      ...pick(
        m,
        'id',
        'title',
        'description',
        'status',
        'order',
        'documents',
        'briefing',
        'debrief',
        'synthesisCheck',
        'scenarioStage',
      ),
      microtasks: m.microtasks.map((task) => ({
        ...pick(
          task,
          'id',
          'title',
          'description',
          'status',
          'assignee',
          'hints',
          'order',
          'skillFocus',
          'narration',
          'learnerBrief',
        ),
        engagement:
          task.engagement &&
          pick(
            task.engagement,
            'durationSeconds',
            'learnerTurnCount',
            'errorCount',
            'conceptsUnlocked',
            'conceptUnlockLabels',
            'closingQuestion',
          ),
      })),
    })),
    pendingTaskCompletion: pending && {
      ...pick(pending, 'microtaskId', 'milestoneId', 'createdAt'),
      reason: '',
    },
    threads: project.threads.map(({ agentId, messages }) => ({
      agentId,
      messages: messages.map((message) =>
        pick(message, 'id', 'agentId', 'roleType', 'content', 'ts', 'microtaskId', 'characterId'),
      ),
    })),
    submissions: project.submissions.map((s) =>
      pick(
        s,
        'id',
        'microtaskId',
        'milestoneId',
        'kind',
        'content',
        'filename',
        'mimeType',
        'fileUrl',
        'fileAssetId',
        'review',
        'createdAt',
      ),
    ),
    evaluations: project.evaluations,
    engagementEvents: project.engagementEvents
      .filter((event) => event.kind === 'stage_synthesis_check')
      .map((event) => ({
        ...pick(event, 'id', 'kind', 'ts', 'milestoneId'),
        payload: { quality: event.payload?.quality },
      })),
  };
}
