import {
  pblWhiteboardEnabled,
  pblWhiteboardLayout,
  pblWhiteboardTeachingRole,
} from './whiteboard-config';
import { HOST_STATE_TAIL_RULES } from '@/lib/ai/request-state-tail';
import 'server-only';
import { communicationRules, type ResponseLanguage } from './communication';
import type {
  AgentRole,
  ArtifactRef,
  MilestoneDefinition,
  ProjectDefinition,
  StageDefinition,
} from '@/lib/pbl/v3/domain/project/project-schema';
import type { CollectedMilestoneState } from '@/lib/pbl/v3/domain/orchestration/types';
import { projectArtifacts } from '@/lib/pbl/v3/domain/orchestration/artifacts';
import {
  buildSystemPrompt,
  quotedDecisionContext,
} from '@/lib/pbl/v3/domain/orchestration/prompts';
import { milestoneOverview, stageStep } from '@/lib/pbl/v3/presentation';
import {
  teachingProductContext,
  productHelpRules,
  type TeachingWorkspaceFacts,
} from './product-context';
import { baseSkill, stepSkill } from './base-skills';
import { mentorDisplayName } from './ui-labels';
import { isFourStageMilestone } from '@/lib/pbl/v3/domain/project/project-schema';

/** What a course package says about one step: its shared Skill once, then its sections in order. */
export interface StageGuide {
  root: string;
  sections: { name: string; text: string }[];
  documents: { path: string; text: string }[];
}
export interface TeachingPromptInput {
  definition: ProjectDefinition;
  stage: StageDefinition;
  milestone: MilestoneDefinition;
  role: AgentRole;
  stageKey: string;
  skill: StageGuide;
  collected: CollectedMilestoneState;
  planText?: string;
  milestoneIndex?: number;
  stageIndex?: number;
  /** The host woke the role because the learner entered this step. */
  automaticEntry?: boolean;
  resumingOpening?: boolean;
  /** This input asks the coder to repair a specific recorded implementation failure. */
  repairEvaluationId?: string;
  pendingRun?: string | null;
  workspace?: TeachingWorkspaceFacts;
  communication?: { uiLocale: string; responseLanguage: ResponseLanguage | null };
}

export function isTeachingRepair({
  stage,
  collected,
  milestone,
  repairEvaluationId,
}: Pick<TeachingPromptInput, 'stage' | 'collected' | 'milestone' | 'repairEvaluationId'>) {
  return (
    (stage.kind === 'check' && stage.checker === 'tests' && !!collected.remediation) ||
    (isFourStageMilestone(milestone) &&
      stage.kind === 'produce' &&
      stage.writes === 'code' &&
      !!repairEvaluationId)
  );
}

/** Public work products each role needs for its handoff. Private evaluator resources stay separate. */
export function teachingReads(
  stage: StageDefinition,
  milestone: MilestoneDefinition,
  repair = false,
): ArtifactRef[] {
  if (repair && stage.kind === 'check') return ['contract', 'decisions.chosen', 'code'];
  const reads = new Set<ArtifactRef>('reads' in stage ? stage.reads : []);
  if (stage.kind === 'dialogue') reads.add('decisions.chosen');
  if (isFourStageMilestone(milestone)) {
    reads.add('contract');
    reads.add('decisions.chosen');
    if (stage.kind === 'dialogue') reads.add('decisions');
    if ((stage.kind === 'produce' && stage.writes === 'code') || stage.kind === 'mentor_say')
      reads.add('plan');
    if (stage.kind === 'mentor_say' || repair) reads.add('code');
  }
  return [...reads];
}

/**
 * The system prompt, in the order a request sends it:
 *
 * 1. Platform — the same for every project, role and step: the tutor Skill, language and
 *    product rules, and the whiteboard Skill when the whiteboard is on.
 * 2. Course — the package's role prompt, this step's data and the package's common rules.
 * 3. Step — the platform Skill for this kind of step, then the package's guidance for it.
 *
 * Nothing here changes while a step is in progress. Facts that do change travel in the request
 * tail (`teachingLiveContext`), and the conversation follows in the messages.
 */
function buildTeachingPrompt(input: TeachingPromptInput) {
  const {
    definition,
    stage,
    milestone,
    role,
    stageKey,
    skill,
    collected,
    planText,
    milestoneIndex = definition.milestones.findIndex((item) => item.id === milestone.id),
    stageIndex = milestone.stages.indexOf(stage),
    automaticEntry = false,
    pendingRun = null,
    workspace,
    communication = { uiLocale: 'en-US', responseLanguage: null },
  } = input;
  // The role teaches at a whiteboard: it gets the explanation Skill and the companion layout.
  const boardTeaching = pblWhiteboardEnabled() && pblWhiteboardTeachingRole(role);
  const repair = isTeachingRepair(input);
  const four = isFourStageMilestone(milestone);
  const discussion = four && stage.kind === 'dialogue';
  const projectMilestones = four ? definition.milestones.map(milestoneOverview) : [];
  const recapping =
    stage.kind === 'mentor_say' && stage.agent === 'mentor' && stage.skill === 'recap';
  const returningMentor =
    input.workspace?.state.journey === 'four-stage' && (discussion || recapping);
  const seed = projectArtifacts({
    reads: teachingReads(stage, milestone, repair),
    milestone,
    state: { decisions: collected.decisions, plan: planText, code: collected.code?.value },
    decisionCatalog: definition.decisions,
  });
  const { current: _entryState, ...productGuide } = teachingProductContext({
    definition,
    stage,
    role,
    workspace,
    uiLocale: communication.uiLocale,
  });
  const platform = [
    baseSkill('pbl-tutor'),
    communicationRules,
    productHelpRules.trim(),
    HOST_STATE_TAIL_RULES,
    ...(boardTeaching ? [baseSkill('pbl-explanation'), pblWhiteboardLayout] : []),
  ];
  const course = buildSystemPrompt({
    role: role,
    seed: {
      productContext: productGuide,
      communication,
      referenceMaterials: skill.documents,
      ...seed,
      projectContext: {
        title: definition.title,
        language: definition.language,
        ...(four
          ? {
              introduction: definition.intro.say,
              description: definition.presentation?.hero.description,
              finishedWork: definition.presentation?.hero.finishedWork,
              milestoneCount: projectMilestones.length,
              currentMilestoneNumber: milestoneIndex + 1,
              milestones: discussion
                ? projectMilestones
                : projectMilestones.map(({ title, goal }) => ({ title, goal })),
            }
          : {}),
      },
      stageEntry: discussion
        ? undefined
        : {
            firstMilestone: milestoneIndex === 0,
            step: stageIndex + 1,
            totalSteps: milestone.stages.length,
            steps: milestone.stages.map((s) => stageStep(s, four)),
            introduction:
              !four && milestoneIndex === 0 && stageIndex === 0 ? definition.intro.say : undefined,
          },
      learningRoadmap: {
        currentStep: stageStep(stage, four),
        nextStep: milestone.stages[stageIndex + 1]
          ? stageStep(milestone.stages[stageIndex + 1]!, four)
          : milestoneIndex + 1 < definition.milestones.length
            ? 'next_milestone'
            : 'project_complete',
      },
      milestone: {
        id: milestone.id,
        title: milestone.title,
        ...(four && { deliverables: milestone.deliverables }),
      },
      goal: projectMilestones[milestoneIndex]?.goal ?? milestone.goal ?? milestone.title,
      ...(stage.kind === 'check'
        ? {
            assessmentContext: {
              checker: stage.checker,
              pendingRun: pendingRun,
              tests: collected.tests
                ? { status: collected.tests.status, feedback: collected.tests.publicFeedback }
                : null,
              quiz: collected.quiz
                ? {
                    passed: collected.quiz.passed,
                    score: collected.quiz.score,
                    total: collected.quiz.total,
                  }
                : null,
            },
          }
        : {}),
      ...(recapping
        ? {
            recordedEvidence: {
              tests: collected.tests
                ? {
                    status: collected.tests.status,
                    feedback: collected.tests.publicFeedback?.slice(0, 8000),
                    workspaceRevision: collected.tests.revision,
                    codeArtifactId: collected.tests.codeArtifactId,
                  }
                : null,
              quiz: collected.quiz
                ? {
                    passed: collected.quiz.passed,
                    score: collected.quiz.score,
                    total: collected.quiz.total,
                    attempt: collected.quiz.attempt,
                    wrongQuestionIndexes: collected.quiz.wrong,
                  }
                : null,
            },
          }
        : {}),
      ...(repair
        ? {
            testFeedback: collected.tests?.publicFeedback,
            publicDiagnostics: collected.tests?.publicDiagnostics,
            remediation: collected.remediation,
            ...(collected.remediation?.kind === 'evaluation_recovery'
              ? {
                  recoveryInstructions:
                    'No reliable test verdict was obtained. This is not confirmed learner error. Help inspect visible project files and run the public build if useful; do not invent hidden test details or change correct code just to guess at a platform problem. The learner may retry assessment. If tooling, dependencies or course fixtures remain broken, explain the blocker and ask for platform/course support; do not claim a pass or reset teaching progress.',
                }
              : {}),
          }
        : {}),
      ...(stage.kind === 'mentor_say' || (four && stage.kind === 'dialogue')
        ? { instruction: stage.say, teaching: milestone.teaching }
        : {}),
      ...(stage.kind === 'produce'
        ? {
            planUpdateMode: stage.planUpdateMode,
            compileBeforeReview: stage.compileBeforeReview,
          }
        : {}),
    },
    project: {
      commonRules: definition.agents.commonRules,
      agents: definition.agents,
    },
  });
  const guidance = [skill.root, ...skill.sections.map((section) => section.text)]
    .map((text) => text.trim())
    .filter(Boolean);
  const step = [
    baseSkill(stepSkill(stage, repair)),
    ...(four && stage.kind === 'dialogue' ? [baseSkill('pbl-project-opening')] : []),
    ...(four && repair ? [baseSkill('pbl-repair')] : []),
    ...(returningMentor
      ? [
          `Your name in the learner’s interface is ${mentorDisplayName(communication.uiLocale)}. You are the same mentor who opens the milestone, discusses its decisions, and returns for the recap. The planner and coder are your two partners. Use this identity even if the course names a separate discussion tutor.`,
        ]
      : []),
    ...(returningMentor && recapping
      ? [
          'Ground an ordinary recap in the recorded decisions, saved work and formal results. When referring to what someone said during the opening, check the original words with read_opening_discussion. Attribute each excerpt to its speaker and this milestone only. An earlier suggestion or habit can differ from the submitted decision and the tested implementation. Another milestone’s recap, a summary or your own suggestion cannot establish that the learner said or mastered something. If the words cannot be found, say so.',
        ]
      : []),
    ...(guidance.length
      ? [
          'Course guidance for this step follows. Use its sequence for a learner who wants guided instruction. Answer a specific question where it arises, including later topics; there are no prerequisite replies. Use the platform rules for controls, assessments and when a step ends.',
          guidance.join('\n\n---\n\n'),
          'End of course guidance.',
        ]
      : []),
  ];
  const systemPrompt = [...platform, course, ...step].join('\n\n');
  const initialContext =
    '\nThis run: ' +
    JSON.stringify({
      stageKey,
      startedBy: input.repairEvaluationId
        ? 'test_repair_request'
        : automaticEntry
          ? 'host_step_entry'
          : 'learner_message',
      ...(input.resumingOpening && {
        resume:
          'Continue from the saved work and the conversation already shown. Complete only the missing parts of the opening. Preserve learner edits; if the artifact is already complete, summarize it without rewriting it.',
      }),
      ...(input.repairEvaluationId && { repairEvaluationId: input.repairEvaluationId }),
    });
  return { systemPrompt, initialContext };
}

/** Only changing state is repeated; the product guide is already in the system prompt. */
export function teachingLiveContext(input: TeachingPromptInput): string {
  const repair = isTeachingRepair(input);
  const chosenVisible = teachingReads(input.stage, input.milestone, repair).includes(
    'decisions.chosen',
  );
  const assessmentVisible =
    input.stage.kind === 'check' ||
    (isFourStageMilestone(input.milestone) &&
      input.stage.kind === 'produce' &&
      input.stage.writes === 'code') ||
    (input.stage.kind === 'mentor_say' &&
      input.stage.agent === 'mentor' &&
      input.stage.skill === 'recap');
  return JSON.stringify({
    productContext: {
      current: teachingProductContext({ ...input, uiLocale: input.communication?.uiLocale })
        .current,
    },
    communication: input.communication ?? { uiLocale: 'en-US', responseLanguage: null },
    stageKey: input.stageKey,
    // The opening describes project milestones. A learner may ask about the workbench on a later turn.
    ...(!input.automaticEntry &&
    input.stage.kind === 'dialogue' &&
    isFourStageMilestone(input.milestone)
      ? { workbenchSteps: input.milestone.stages.map((stage) => stageStep(stage, true)) }
      : {}),
    ...(input.repairEvaluationId && { repairEvaluationId: input.repairEvaluationId }),
    // Builds also run during planning/coding; their existing ID must survive
    // compaction so the Agent collects it instead of starting another command.
    pendingRun: input.pendingRun ?? null,
    ...(chosenVisible
      ? projectArtifacts({
          reads: ['decisions.chosen'],
          milestone: input.milestone,
          state: { decisions: input.collected.decisions },
          decisionCatalog: input.definition.decisions,
        })
      : {}),
    ...(assessmentVisible
      ? {
          currentAssessment: {
            pendingRun: input.pendingRun ?? null,
            tests: input.collected.tests
              ? {
                  status: input.collected.tests.status,
                  ...((repair || input.stage.kind !== 'produce') && {
                    publicFeedback: input.collected.tests.publicFeedback,
                  }),
                  workspaceRevision: input.collected.tests.revision,
                  codeArtifactId: input.collected.tests.codeArtifactId,
                }
              : null,
            quiz: input.collected.quiz
              ? {
                  passed: input.collected.quiz.passed,
                  score: input.collected.quiz.score,
                  total: input.collected.quiz.total,
                  attempt: input.collected.quiz.attempt,
                }
              : null,
          },
        }
      : {}),
  });
}

export function teachingLiveSuffix(live: string, boardReplyDelivered = false): string {
  if (!live) return '';
  const { decisionsChosen, pblWhiteboardTail, ...hostContext } = JSON.parse(live);
  return (
    `\nAuthoritative live teaching state (current facts override earlier state; the static product guide still applies): ${JSON.stringify(hostContext)}` +
    (decisionsChosen === undefined ? '' : quotedDecisionContext(decisionsChosen)) +
    (pblWhiteboardTail ? '\n' + pblWhiteboardTail : '') +
    (pblWhiteboardTail && boardReplyDelivered
      ? '\nReply delivery: You are partway through the same learner-visible reply. All ordinary assistant text above since the learner last spoke has already been delivered. Continue from its last point; the board result did not begin another answer.'
      : '')
  );
}

/** The complete system prompt and the size of one request's fixed and live parts. */
export function renderTeachingPrompt(input: TeachingPromptInput) {
  const { systemPrompt, initialContext } = buildTeachingPrompt(input);
  return {
    systemPrompt,
    initialContext,
    bytes: Buffer.byteLength(
      systemPrompt + initialContext + teachingLiveSuffix(teachingLiveContext(input)),
    ),
  };
}
