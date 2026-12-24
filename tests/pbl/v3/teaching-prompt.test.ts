import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { HOST_STATE_TAIL_RULES } from '@/lib/ai/request-state-tail';
import { teachingReplyLength } from '@/lib/server/pbl-v3/reply-length';
import { baseSkill, type BaseSkill } from '@/lib/server/pbl-v3/base-skills';
import { installedProject, type InstalledProject } from '@/lib/server/pbl-v3/catalog';
import { communicationRules } from '@/lib/server/pbl-v3/communication';
import { productHelpRules, type TeachingWorkspaceFacts } from '@/lib/server/pbl-v3/product-context';
import {
  fourStageStudyProject,
  indexProjectFiles,
  packageBuiltin,
  packagedStageSkill,
  validateProjectPackage,
  type ProjectDescriptor,
} from '@/lib/server/pbl-v3/project-package';
import {
  renderTeachingPrompt,
  teachingLiveContext,
  teachingLiveSuffix,
  type TeachingPromptInput,
} from '@/lib/server/pbl-v3/teaching-prompt';
import { visibleProductLabels } from '@/lib/server/pbl-v3/ui-labels';
import { pblWhiteboardLayout } from '@/lib/server/pbl-v3/whiteboard-config';
import {
  isTutorLedStage,
  markStageOpened,
  startOrchestration,
} from '@/lib/pbl/v3/domain/orchestration/transition';
import type { EvaluationResult } from '@/lib/pbl/v3/domain/orchestration/types';
import type { AgentRole } from '@/lib/pbl/v3/domain/project/project-schema';

// The earlier protocol's progression tools. No model calls them any more.
const REMOVED_TOOLS = [
  'read_next_skill',
  'request_skill_review',
  'complete_stage',
  'request_learner_help',
  'respond_to_learner',
];

function authoredFiles(directory: string, prefix = ''): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      Object.assign(files, authoredFiles(join(directory, entry.name), `${prefix}${entry.name}/`));
    else files[prefix + entry.name] = readFileSync(join(directory, entry.name), 'utf8');
  return files;
}
function authoredCourse(directory: string): InstalledProject {
  const files = authoredFiles(directory);
  const { id, version } = JSON.parse(files['project.json']!);
  return validateProjectPackage(indexProjectFiles(id, version, files)).project;
}

// Exercise both the platform sample and an independently authored seven-stage package.
const sample = installedProject({ id: 'greeting-python', version: '1.0.0' });
const sevenStageExample = authoredCourse(resolve('examples/pbl/future-self-lite'));

function greetingWithDecisionForms() {
  const bundle = packageBuiltin(fourStageStudyProject(sample));
  const files = { ...bundle.files };
  const descriptor: ProjectDescriptor = JSON.parse(files['project.json']!);
  const { definition } = descriptor;
  const milestone = definition.milestones[0]!;
  definition.presentation = {
    hero: {
      description: 'Build a greeting function.',
      finishedWork: 'A personalized greeting returned to its caller.',
    },
  };
  milestone.goal = 'Return a greeting for a supplied name.';
  milestone.teaching = {
    purpose: 'Explain how a parameter becomes part of the return value.',
    concepts: ['parameters', 'string formatting'],
    targetOutcome: 'A greeting that incorporates the given name.',
    boundaries: [],
  };
  milestone.deliverables = ['A callable greeting function'];
  definition.decisions[0]!.requiresRationale = true;
  definition.decisions.push({
    ...definition.decisions[0]!,
    id: 'empty-name',
    responseType: 'text',
    options: [],
    desc: 'Behavior for an empty name.',
    decisionPrompt: 'What should a blank name produce?',
    rubricAnchor: 'EMPTY_NAME_RUBRIC',
  });
  milestone.decisions.push('empty-name');
  definition.visibility.answerKeys = ['rubric/answer.txt'];
  definition.visibility.testSupport = ['tests/support.txt'];
  files['rubric/answer.txt'] = 'Hidden grading note for the greeting.';
  files['tests/support.txt'] = 'Hidden test setup for the greeting.';
  for (const binding of descriptor.teaching)
    for (const path of binding.documents) files[path] = `Reference note for ${binding.stage}.`;
  files['project.json'] = JSON.stringify(descriptor);
  return validateProjectPackage(indexProjectFiles(descriptor.id, descriptor.version, files))
    .project;
}

const course = greetingWithDecisionForms();
const projects: [string, InstalledProject][] = [
  ['the built-in sample', sample],
  ['the packaged seven-stage example', sevenStageExample],
];

interface Step {
  name: string;
  index: number;
  /** A formal test failed and the coder is helping repair it. */
  repair: boolean;
  skill: BaseSkill;
}
const STEPS: Step[] = [
  { name: 'teaching', index: 0, repair: false, skill: 'pbl-teach' },
  { name: 'decision', index: 1, repair: false, skill: 'pbl-decide' },
  { name: 'plan', index: 2, repair: false, skill: 'pbl-plan' },
  { name: 'code', index: 3, repair: false, skill: 'pbl-code' },
  { name: 'tests', index: 4, repair: false, skill: 'pbl-check' },
  { name: 'test repair', index: 4, repair: true, skill: 'pbl-repair' },
  { name: 'quiz', index: 5, repair: false, skill: 'pbl-check' },
  { name: 'recap', index: 6, repair: false, skill: 'pbl-recap' },
];
const step = (name: string) => STEPS.find((item) => item.name === name)!;
const STEP_SKILLS = [...new Set(STEPS.map((item) => item.skill))];

it('budgets each four-stage opening for its work and ordinary questions for the question itself', () => {
  const project = greetingWithDecisionForms();
  const opening = (index: number) => ({
    ...turn(project, { ...step('teaching'), index }),
    automaticEntry: true,
  });
  const targets = [0, 1, 2, 3].map((index) => teachingReplyLength(opening(index)).target);
  const question = { ...opening(0), automaticEntry: false };
  expect(targets[0]).toBeGreaterThan(targets[3]!);
  expect(targets.every((n) => n > teachingReplyLength(question).target)).toBe(true);
  const more = structuredClone(opening(0));
  more.milestone.decisions.push('another-required-decision');
  expect(teachingReplyLength(more).ceiling).toBeGreaterThan(
    teachingReplyLength(opening(0)).ceiling,
  );
  expect(teachingReplyLength({ ...question, resumingOpening: true })).toEqual(
    teachingReplyLength(opening(0)),
  );
});

type Turn = TeachingPromptInput & { workspace: TeachingWorkspaceFacts };

function testRun(milestoneId: string, status: 'passed' | 'failed'): EvaluationResult {
  return {
    id: `${status}-test`,
    status,
    evaluator: 'test',
    milestoneId,
    stageIndex: 4,
    revision: { id: 'revision', provider: 'local-snapshot', createdAt: '2026-01-01' },
    decisionRecordIds: [],
    startedAt: '2026-01-01',
    completedAt: '2026-01-01',
    ...(status === 'failed' ? { publicFeedback: 'A public test failed.' } : {}),
  };
}

/**
 * One request of a role in a step, as the runner would assemble it.
 * `opened`: the host recorded that the tutor's opening reached the learner.
 * `artifactSaved`: the host saw the file of a plan or code step saved since it was entered.
 */
function turn(
  project: InstalledProject,
  { index, repair }: Step,
  {
    opened = false,
    uiLocale = 'en-US',
    artifactSaved,
    milestoneIndex = 0,
  }: { opened?: boolean; uiLocale?: string; artifactSaved?: boolean; milestoneIndex?: number } = {},
): Turn {
  const { definition } = project;
  const milestone = definition.milestones[milestoneIndex]!;
  const stage = milestone.stages[index]!;
  let state = startOrchestration(definition).state;
  state.position = { milestoneId: milestone.id, milestoneIndex, stageIndex: index };
  if (repair) {
    const collected = state.collected[milestone.id]!;
    collected.tests = testRun(milestone.id, 'failed');
    collected.remediation = {
      id: 'repair',
      kind: 'implementation_repair',
      target: 'coder',
      reason: 'A public test failed.',
      attempt: 1,
      evaluationId: collected.tests.id,
    };
  }
  // The host records an opening only for a step its tutor leads.
  if (opened && isTutorLedStage(stage, milestone)) state = markStageOpened(definition, state).state;
  const role: AgentRole = repair ? 'coder' : 'agent' in stage ? stage.agent : 'mentor';
  const stageKey = `${milestone.id}:${index}`;
  return {
    definition,
    milestone,
    stage,
    role,
    stageKey,
    skill: packagedStageSkill(project, stage, stageKey, role),
    collected: state.collected[milestone.id]!,
    communication: { uiLocale, responseLanguage: null },
    workspace: {
      state,
      decisionStageStarted: stage.kind === 'dialogue',
      evaluation: null,
      environment: { state: 'running', ready: true },
      ...(artifactSaved === undefined ? {} : { artifactSaved }),
      observedFiles: [],
      completeFileList: false,
      buildAvailable: true,
      tools: ['read_file', 'write_file', 'set_response_language'],
    },
  };
}

const prompt = (input: TeachingPromptInput) => renderTeachingPrompt(input).systemPrompt;
const tail = (input: TeachingPromptInput) =>
  renderTeachingPrompt(input).initialContext + teachingLiveSuffix(teachingLiveContext(input));
const live = (input: TeachingPromptInput) => JSON.parse(teachingLiveContext(input));
const exit = (input: TeachingPromptInput) => live(input).productContext.current.exit;
const count = (text: string, part: string) => text.split(part).length - 1;

/** The text a course author wrote for this step: the shared Skill, then each section. */
const guidance = (input: TeachingPromptInput) =>
  [input.skill.root, ...input.skill.sections.map((section) => section.text)]
    .map((text) => text.trim())
    .filter(Boolean);

const PLATFORM = [
  baseSkill('pbl-tutor'),
  communicationRules,
  productHelpRules.trim(),
  HOST_STATE_TAIL_RULES,
];
const BOARD = [pblWhiteboardLayout];

/** Split a system prompt where the course's role prompt and the step Skill begin. */
function layers(input: TeachingPromptInput, skill: BaseSkill) {
  const text = prompt(input);
  const roleHead = input.definition.agents[input.role]!.systemPrompt.split('{{seed}}')[0]!;
  const courseAt = text.indexOf(roleHead);
  const stepAt = text.lastIndexOf(baseSkill(skill));
  expect(courseAt).toBeGreaterThan(0);
  expect(stepAt).toBeGreaterThan(courseAt);
  return {
    platform: text.slice(0, courseAt),
    course: text.slice(courseAt, stepAt),
    step: text.slice(stepAt),
  };
}

beforeEach(() => {
  vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(projects)('system prompt layers for %s', (_name, project) => {
  it.each(STEPS)('sends platform, course and step in that order in the $name step', (item) => {
    const input = turn(project, item);
    const { platform, course: courseLayer, step: stepLayer } = layers(input, item.skill);
    // Platform: the tutor Skill, language rules, product rules and the request-tail rules.
    expect(platform).toBe(PLATFORM.map((part) => `${part}\n\n`).join(''));
    // Course: the package's role prompt, this step's data, then the package's common rules.
    const { milestone, definition } = input;
    expect(courseLayer).toContain('"productContext":{');
    expect(courseLayer).toContain(
      `"milestone":${JSON.stringify({ id: milestone.id, title: milestone.title })}`,
    );
    expect(courseLayer.endsWith(`${definition.agents.commonRules}\n\n`)).toBe(true);
    // Step: the platform Skill for this kind of step, then what the course wrote for it.
    expect(stepLayer.startsWith(baseSkill(item.skill))).toBe(true);
    const authored = guidance(input);
    if (!authored.length) expect(stepLayer).toBe(baseSkill(item.skill));
    let from = baseSkill(item.skill).length;
    for (const text of authored) {
      const at = stepLayer.indexOf(text, from);
      expect(at).toBeGreaterThanOrEqual(from);
      from = at + text.length;
    }
    // Each platform part is sent once; none is repeated in a later layer.
    for (const part of PLATFORM) expect(count(prompt(input), part)).toBe(1);
  });

  it.each(STEPS)('loads $skill, and no other step Skill, in the $name step', (item) => {
    const text = prompt(turn(project, item));
    expect(count(text, baseSkill(item.skill))).toBe(1);
    for (const other of STEP_SKILLS)
      if (other !== item.skill) expect(text).not.toContain(baseSkill(other));
    expect(text).not.toContain(baseSkill('pbl-explanation'));
  });

  it('gives a role the same platform layer, byte for byte, in every step it works in', () => {
    const byRole = new Map<AgentRole, string[]>();
    for (const item of STEPS)
      for (const uiLocale of ['en-US', 'zh-CN'])
        for (const opened of [false, true]) {
          const input = turn(project, item, { uiLocale, opened });
          byRole.set(input.role, [
            ...(byRole.get(input.role) ?? []),
            layers(input, item.skill).platform,
          ]);
        }
    expect([...byRole.keys()].sort()).toEqual(['coder', 'discussion', 'mentor', 'planner']);
    for (const [role, seen] of byRole) {
      // Discussion teaches and discusses decisions; the coder implements and repairs;
      // the mentor introduces tests and the quiz and leads the recap.
      if (role !== 'planner') expect(seen.length).toBeGreaterThan(4);
      expect(new Set(seen).size).toBe(1);
    }
    // The platform layer is also the same from one role to the next.
    expect(new Set([...byRole.values()].flat()).size).toBe(1);
  });

  it.each(STEPS)(
    'adds board guidance to the platform layer when the whiteboard is on, in the $name step',
    (item) => {
      const input = turn(project, item);
      const off = prompt(input);
      vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', 'true');
      const on = layers(input, item.skill);
      expect(on.platform).toBe([...PLATFORM, ...BOARD].map((part) => `${part}\n\n`).join(''));
      // Nothing else moves: the course and step layers are the ones sent with the board off.
      expect(off.endsWith(on.course + on.step)).toBe(true);
      expect(on.platform + on.course + on.step).toBe(
        off.replace(
          HOST_STATE_TAIL_RULES,
          () => HOST_STATE_TAIL_RULES + BOARD.map((part) => `\n\n${part}`).join(''),
        ),
      );
    },
  );

  it.each([
    ['off', ''],
    ['on', 'true'],
  ])('names no removed progression tool in any step with the whiteboard %s', (_state, flag) => {
    vi.stubEnv('OPENMAIC_PBL_V3_WHITEBOARD', flag);
    for (const item of STEPS)
      for (const opened of [false, true]) {
        const input = turn(project, item, { opened });
        // A course author's own guidance is theirs to word; everything around it is the platform's.
        const platformOwned = guidance(input).reduce(
          (text, authored) => text.replace(authored, () => ''),
          prompt({ ...input, automaticEntry: !opened }),
        );
        const requestTail = tail({ ...input, automaticEntry: !opened });
        for (const tool of REMOVED_TOOLS) {
          expect(platformOwned).not.toContain(tool);
          expect(requestTail).not.toContain(tool);
        }
      }
  });
});

it.each(STEPS)(
  'names no removed progression tool anywhere in the built-in sample $name step',
  (item) => {
    // The sample ships no course package, so its whole prompt is platform text.
    const input = turn(sample, item);
    for (const tool of REMOVED_TOOLS) expect(prompt(input) + tail(input)).not.toContain(tool);
  },
);

describe('four-stage teaching requests', () => {
  const four = course;

  it('gives the coder the actual task drawer link in the interface language', () => {
    const coding = { ...step('code'), index: 2 };
    const chinese = prompt(turn(four, coding, { uiLocale: 'zh-CN' }));
    expect(chinese).toContain('[当前任务](#pbl-task)');
    expect(chinese).not.toContain('[Current task](#pbl-task)');
    expect(chinese).not.toContain('open Current task for the results');
    expect(prompt(turn(four, coding, { uiLocale: 'en-US' }))).toContain(
      '[Current task](#pbl-task)',
    );
  });

  it('uses the same visible mentor at both ends and limits opening recall to the four-stage recap', () => {
    const turns = (project: InstalledProject) =>
      project.definition.milestones[0]!.stages.map((_, index) =>
        prompt(turn(project, { ...step('teaching'), index }, { uiLocale: 'zh-CN' })),
      );
    const prompts = turns(four);
    expect(
      prompts.map((p) => p.includes('Your name in the learner’s interface is 莫老师.')),
    ).toEqual([true, false, false, true]);
    expect(prompts.map((p) => p.includes('read_opening_discussion'))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(prompts[3]).toContain('Attribute each excerpt to its speaker and this milestone only');
    expect(turns(sevenStageExample).join('\n')).not.toMatch(
      /read_opening_discussion|same mentor who opens/,
    );
  });

  function opening(project: InstalledProject, milestoneIndex = 0) {
    const input = turn(project, step('teaching'), { milestoneIndex });
    const text = prompt({ ...input, automaticEntry: true });
    // All four-stage prompts separate the host's JSON from quoted learner responses.
    const start = text.indexOf('{"productContext":');
    expect(start).toBeGreaterThan(0);
    const seed = JSON.parse(text.slice(start, text.indexOf('\n', start)));
    return { text, seed };
  }

  it('opens a single-milestone project with its finished work, concepts and both decision forms', () => {
    const { text, seed } = opening(four);
    const milestone = four.definition.milestones[0]!;
    expect(seed.projectContext).toMatchObject({
      introduction: four.definition.intro.say,
      description: four.definition.presentation!.hero.description,
      finishedWork: four.definition.presentation!.hero.finishedWork,
      milestoneCount: 1,
      currentMilestoneNumber: 1,
      milestones: [
        {
          title: milestone.title,
          goal: milestone.goal,
          outcome: milestone.teaching!.targetOutcome,
          deliverables: milestone.deliverables,
        },
      ],
    });
    expect(seed).not.toHaveProperty('stageEntry');
    const decisionInput = turn(four, step('teaching'));
    expect(live({ ...decisionInput, automaticEntry: true })).not.toHaveProperty('workbenchSteps');
    expect(live(decisionInput).workbenchSteps).toEqual([
      'learnAndDecide',
      'planImplementation',
      'implementAndTest',
      'recapAndQuiz',
    ]);
    expect(seed.teaching.concepts).toEqual(milestone.teaching!.concepts);
    expect(seed.decisions).toMatchObject([
      {
        id: 'format',
        prompt: four.definition.decisions[0]!.decisionPrompt,
        requiresRationale: true,
      },
      { id: 'empty-name', responseType: 'text', requiresRationale: true },
    ]);
    expect(text).toContain(baseSkill('pbl-project-opening'));
    expect(text).toContain(four.definition.presentation!.hero.finishedWork!);
    expect(text).not.toContain(baseSkill('pbl-plan'));
  });

  it('gives the first opening the full milestone outline and teaches only the current milestone material', () => {
    const project = fourStageStudyProject(
      structuredClone(installedProject({ id: 'greeting-python-lab', version: '1.2.0' })),
    );
    const [first, second] = project.definition.milestones;
    // The published package describes this future task in its title alone.
    const published = opening(project);
    expect(published.seed.projectContext.milestones[1]).toEqual({
      id: second!.id,
      title: 'Handle surrounding whitespace',
      deliverables: [],
    });
    expect(published.text).not.toContain(second!.teaching!.purpose);
    second!.shareResult = {
      title: 'Published outcome',
      description: 'A greeting that handles spaces around a name.',
    };
    second!.deliverables = ['A greeting with the same return behavior for a padded name'];
    const entry = opening(project);
    expect(entry.seed.projectContext).toMatchObject({
      milestoneCount: 2,
      currentMilestoneNumber: 1,
    });
    expect(entry.seed.projectContext.milestones).toMatchObject([
      { id: first!.id, title: first!.title },
      {
        id: second!.id,
        title: 'Handle surrounding whitespace',
        outcome: second!.shareResult.description,
        deliverables: second!.deliverables,
      },
    ]);
    expect(entry.seed.projectContext).not.toHaveProperty('finishedWork');
    expect(entry.text).not.toContain(second!.contract!);
    expect(entry.text).not.toContain(second!.quiz[0]!.q);
    expect(entry.seed.teaching.concepts).toEqual(first!.teaching!.concepts);
    const next = opening(project, 1).seed;
    expect(next.projectContext.currentMilestoneNumber).toBe(2);
    expect(next.milestone.id).toBe(second!.id);
    expect(next.teaching.concepts).toEqual(second!.teaching!.concepts);
    expect(next.decisions).toEqual([]);
  });

  it('keeps sparse packages grounded in their own brief and current contract', () => {
    const project = fourStageStudyProject(sevenStageExample);
    const { seed } = opening(project);
    const milestone = project.definition.milestones[0]!;
    expect(seed.projectContext.introduction).toBe(project.definition.intro.say);
    expect(seed.projectContext).not.toHaveProperty('finishedWork');
    expect(seed.projectContext.milestones).toEqual([
      { id: milestone.id, title: milestone.title, deliverables: [] },
    ]);
    expect(seed.contract).toBe(milestone.contract);
    expect(seed.decisions).toEqual([]);
    expect(seed).not.toHaveProperty('teaching');
  });

  it('describes the live decision form during an opening and after an interruption', () => {
    const input = turn(four, step('teaching'));
    let current = live(input).productContext.current;
    expect(current.learnerActions).toContain('decide');
    expect(current.assistanceDelivery).toContain('already fill in and submit');
    expect(current.exit.showing).toBe(false);
    input.workspace.pausedOpeningQuestion = true;
    current = live(input).productContext.current;
    expect(current.learnerActions).toEqual(expect.arrayContaining(['chat', 'decide']));
    expect(current.assistanceDelivery).toContain('resume the opening');
    expect(current.exit.waitingFor).toContain('resume the opening');
    input.collected.decisions = input.milestone.decisions.map((id) => ({
      id,
      chosen:
        input.definition.decisions.find((decision) => decision.id === id)!.options[0]?.id ??
        'Find the matching item by its id.',
      revision: 1,
    }));
    expect(live(input).productContext.current.exit.showing).toBe(false);
    input.workspace.pausedOpeningQuestion = false;
    input.workspace.state = markStageOpened(input.definition, input.workspace.state).state;
    expect(live(input).productContext.current.exit.showing).toBe(true);
    expect(prompt(input)).toContain('wait until your turn finishes');
  });

  it('tells the coder about an application prerequisite before the first formal test', () => {
    const input = turn(four, { ...step('code'), index: 2 });
    expect(live(input).productContext.current.exit.waitingFor).toContain('Run the formal tests');
    input.workspace.applicationEvidenceCase = `${input.milestone.id}-evidence`;
    expect(live(input).productContext.current.exit.waitingFor).toContain(
      'perform the required action in the application',
    );
  });

  it('guides the coder through an application retry without prescribing a file edit', () => {
    const input = turn(
      structuredClone(four),
      { ...step('test repair'), index: 2 },
      { opened: true, uiLocale: 'zh-CN' },
    );
    const id = `${input.milestone.id}-evidence`;
    input.workspace.applicationEvidenceCase = id;
    input.milestone.publicTestFeedback = { [id]: 'Run the comparison and wait for the report.' };
    const receipt = input.collected.tests!;
    input.workspace.state.milestones[0]!.evaluationIds.push(receipt.id);
    receipt.codeArtifactId = 'saved';
    input.collected.code = {
      id: receipt.codeArtifactId,
      kind: 'code',
      value: 'greeting.py',
      revision: 1,
      milestoneId: input.milestone.id,
      workspaceRevisionId: receipt.revision.id,
    };
    const checks = [
      { id, label: 'Report', reason: 'output' as 'output' | 'timeout', passed: false },
    ];
    receipt.publicDiagnostics = {
      kind: 'assertion',
      summary: 'Failed',
      reportGenerated: false,
      caseResults: checks,
    };
    const context = () => live(input).productContext;
    expect(prompt(input)).toContain('"runTests":"重新测试"');
    expect(context().current.exit.waitingFor).toContain('retest without editing code');
    expect(context().current.recorded.tests.applicationCheckHint).toBe(
      input.milestone.publicTestFeedback[id],
    );
    expect(prompt(input)).toContain('Never suggest or make an unrelated edit');
    expect(tail(input)).not.toContain('A public test failed.');
    input.repairEvaluationId = input.collected.tests!.id;
    expect(prompt(input)).toContain(
      'A failed application check alone does not establish a code defect',
    );
    checks.push({ id: 'configuration', label: 'Configuration', reason: 'output', passed: false });
    expect(context().current.exit.waitingFor).toContain('Other checks also failed');
    expect(context().current.exit.waitingFor).not.toContain('retest without editing code');
    expect(context().current.recorded.tests.applicationCheckHint).toBeUndefined();
    checks.shift();
    expect(context().current.controls.runTests).toBe(false);
    expect(context().current.exit.waitingFor).toContain('Review the failed checks');
    checks[0] = { id, label: 'Report', reason: 'timeout', passed: false };
    expect(context().current.controls.runTests).toBe(false);
    expect(context().current.recorded.tests.applicationCheckHint).toBeUndefined();
    expect(context().current.exit.waitingFor).not.toContain('retest without editing code');
    input.collected.tests = null;
    input.repairEvaluationId = undefined;
    expect(prompt(input)).toContain('"runTests":"重新测试"');
  });

  it('keeps the separate testing step on an earlier journey even with an application check', () => {
    const input = turn(sevenStageExample, step('code'), { opened: true });
    input.workspace.applicationEvidenceCase = `${input.milestone.id}-evidence`;
    expect(live(input).productContext.current.controls.runTests).toBe(false);
    expect(tail(input)).not.toContain('retest without editing code');
    expect(prompt(input)).toContain('When testing is a separate step');
  });

  it('delivers the accepted plan and submitted choices to the coder even for a sparse native declaration', () => {
    const input = turn(four, { ...step('code'), index: 2 });
    if (input.stage.kind !== 'produce') throw new Error('missing coder');
    input.stage = { ...input.stage, reads: [] };
    input.planText = 'Learner-edited plan on disk';
    input.collected.decisions = [
      { id: input.milestone.decisions[0], chosen: 'Formal choice', revision: 2 },
    ];
    expect(prompt(input)).toContain('Learner-edited plan on disk');
    expect(tail(input)).toContain('Formal choice');
    expect(prompt(input)).not.toContain(baseSkill('pbl-project-opening'));
  });
  it('supplies the failure and repair instructions only for an explicit coder repair request', () => {
    const input = turn(four, { ...step('test repair'), index: 2 });
    expect(prompt(input)).not.toContain(baseSkill('pbl-repair'));
    expect(prompt(input) + tail(input)).not.toContain('A public test failed.');
    expect(live(input).currentAssessment.tests.status).toBe('failed');
    input.repairEvaluationId = input.collected.tests!.id;
    expect(prompt(input) + tail(input)).toContain('A public test failed.');
    const request = renderTeachingPrompt(input);
    expect(request.initialContext).toContain('test_repair_request');
    expect(request.initialContext).not.toContain('host_step_entry');
    expect(request.initialContext).not.toContain('learner_message');
    expect(JSON.parse(teachingLiveContext(input)).repairEvaluationId).toBe(
      input.collected.tests!.id,
    );
    expect(request.systemPrompt).toContain(baseSkill('pbl-repair'));
    expect(request.systemPrompt).toContain('The learner initiates each formal retest');
  });
});

describe('course package guidance', () => {
  const { bundle, descriptor } = course.coursePackage!;
  const bound: Step[] = [
    { ...step('decision'), name: 'teaching', index: 0 },
    { ...step('plan'), index: 1 },
    { ...step('code'), index: 2 },
    { ...step('recap'), index: 3 },
  ];
  const plan = bound[1]!;

  it('binds guidance to the steps a tutor leads', () => {
    expect(descriptor.teaching.map((binding) => [binding.stage, binding.role])).toEqual(
      bound.map((item) => {
        const input = turn(course, item);
        return [input.stageKey, input.role];
      }),
    );
  });

  it.each(bound)(
    'gives the shared Skill once, then every section in its declared order, in the $name step',
    (item) => {
      const input = turn(course, item);
      const binding = descriptor.teaching.find(
        (candidate) => candidate.stage === input.stageKey && candidate.role === input.role,
      )!;
      const root = bundle.files[binding.entrypoint]!.trim();
      const sections = binding.sections.map((section) => bundle.files[section.path]!.trim());
      expect(root).toBeTruthy();
      expect(sections.every(Boolean)).toBe(true);
      const text = prompt(input);
      expect(count(text, root)).toBe(1);
      for (const section of sections) expect(count(text, section)).toBe(1);
      const positions = [baseSkill(item.skill), root, ...sections].map((part) =>
        text.indexOf(part),
      );
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      // Nothing follows the last section but the one line that closes the course's guidance.
      const rest = text.slice(positions.at(-1)! + sections.at(-1)!.length).trim();
      expect(rest.split('\n')).toHaveLength(1);
    },
  );

  it('carries answer keys and test support the prompt must never quote', () => {
    const { answerKeys, testSupport } = course.definition.visibility;
    expect([...answerKeys, ...testSupport].length).toBeGreaterThan(0);
    for (const path of [...answerKeys, ...testSupport]) {
      const contents = bundle.files[path];
      expect(contents).toBeTruthy();
      for (const item of bound) {
        const input = turn(course, item);
        expect(prompt(input) + tail(input)).not.toContain(JSON.stringify(contents).slice(1, -1));
      }
    }
  });

  it('declares more than one section for at least one step, so their order is observable', () => {
    expect(bound.some((item) => turn(course, item).skill.sections.length > 1)).toBe(true);
  });

  it('follows the declared order, not the section names', () => {
    const input = turn(course, plan);
    input.skill = {
      root: 'SHARED_SENTINEL',
      sections: [
        { name: 'B-second.md', text: 'DECLARED_FIRST' },
        { name: 'A-first.md', text: 'DECLARED_SECOND' },
      ],
      documents: [],
    };
    const text = prompt(input);
    expect(text.indexOf('SHARED_SENTINEL')).toBeLessThan(text.indexOf('DECLARED_FIRST'));
    expect(text.indexOf('DECLARED_FIRST')).toBeLessThan(text.indexOf('DECLARED_SECOND'));
    expect(count(text, 'SHARED_SENTINEL')).toBe(1);
  });

  it('ends a step the package gives no guidance for with the platform Skill alone', () => {
    for (const name of ['tests', 'quiz']) {
      const item = step(name);
      const input = turn(sevenStageExample, item);
      expect(input.skill).toEqual({ root: '', sections: [], documents: [] });
      expect(prompt(input).endsWith(baseSkill(item.skill))).toBe(true);
    }
    // The same holds for any package step that is given an empty guide.
    const input = {
      ...turn(course, plan),
      skill: { root: '', sections: [], documents: [] },
    };
    expect(prompt(input).endsWith(baseSkill('pbl-plan'))).toBe(true);
  });

  it('sends a step its reference documents once, with the course data', () => {
    let documents = 0;
    for (const item of bound) {
      const input = turn(course, item);
      const { course: courseLayer, step: stepLayer } = layers(input, item.skill);
      for (const document of input.skill.documents) {
        const quoted = JSON.stringify(document.text);
        expect(count(courseLayer, quoted)).toBe(1);
        expect(stepLayer).not.toContain(quoted);
        expect(tail(input)).not.toContain(quoted);
        documents++;
      }
    }
    expect(documents).toBeGreaterThan(0);
  });
});

describe.each(projects)('what a role is given in %s', (_name, project) => {
  it.each(STEPS)('keeps quiz answers, private tests and the rubric from the $name step', (item) => {
    const input = turn(project, item);
    input.collected.quiz = {
      id: 'quiz-1',
      attempt: 1,
      passed: false,
      score: 1,
      total: input.milestone.quiz.length,
      wrong: [1],
      answers: [0],
      review: [{ questionIndex: 1, correctAnswer: 1, explanation: 'REVIEW_ANSWER_SENTINEL' }],
    };
    const sent = prompt(input) + tail(input);
    expect(sent).not.toContain('REVIEW_ANSWER_SENTINEL');
    expect(sent).not.toContain('"correctAnswer"');
    expect(sent).not.toContain('"answers"');
    expect(input.milestone.quiz.length).toBeGreaterThan(0);
    for (const question of input.milestone.quiz) expect(sent).not.toContain(question.explain);
    for (const decision of input.definition.decisions)
      expect(sent).not.toContain(decision.rubricAnchor);
    // A course package carries its answer keys and test support as files of its own.
    const files = project.coursePackage?.bundle.files ?? {};
    const { answerKeys, testSupport } = input.definition.visibility;
    for (const path of [...answerKeys, ...testSupport])
      if (files[path]) expect(sent).not.toContain(JSON.stringify(files[path]).slice(1, -1));
  });

  it.each(STEPS)('gives the $name step only the artifacts its stage reads', (item) => {
    const input = turn(project, item);
    input.planText = 'PLAN_SENTINEL';
    input.collected.code = {
      id: 'code',
      kind: 'code',
      milestoneId: input.milestone.id,
      revision: 1,
      value: 'CODE_SENTINEL',
    };
    input.collected.decisions = [
      { id: input.milestone.decisions[0]!, chosen: 'DECISION_SENTINEL', revision: 0 },
    ];
    const reads: readonly string[] = 'reads' in input.stage ? input.stage.reads : [];
    // Repairing a failed test reads the code and the choices behind it; a decision step always
    // shows the choices submitted so far. Otherwise the stage's own declaration decides.
    const sees = {
      PLAN_SENTINEL: reads.includes('plan'),
      CODE_SENTINEL: item.repair || reads.includes('code'),
      DECISION_SENTINEL:
        item.repair || input.stage.kind === 'dialogue' || reads.includes('decisions.chosen'),
    };
    const sent = prompt(input) + tail(input);
    for (const [sentinel, visible] of Object.entries(sees))
      expect(sent.includes(sentinel), `${sentinel} in ${item.name}`).toBe(visible);
    // The plan and the code never ride in the request tail.
    expect(tail(input)).not.toContain('PLAN_SENTINEL');
    expect(tail(input)).not.toContain('CODE_SENTINEL');
  });

  it('shows the test and quiz steps no plan and no submitted choice', () => {
    for (const name of ['tests', 'quiz']) {
      const input = turn(project, step(name));
      input.planText = 'PLAN_SENTINEL';
      input.collected.decisions = [
        { id: input.milestone.decisions[0]!, chosen: 'DECISION_SENTINEL', revision: 0 },
      ];
      expect(prompt(input) + tail(input)).not.toMatch(/PLAN_SENTINEL|DECISION_SENTINEL/);
    }
  });
});

describe.each(projects)('the request tail for %s', (_name, project) => {
  it.each(STEPS)('carries only what can change during the $name step', (item) => {
    const input = turn(project, item);
    const state = live(input);
    const keys = Object.keys(state);
    expect(keys).toEqual(
      expect.arrayContaining(['productContext', 'communication', 'stageKey', 'pendingRun']),
    );
    for (const key of keys)
      expect([
        'productContext',
        'communication',
        'stageKey',
        'pendingRun',
        'decisionsChosen',
        'currentAssessment',
      ]).toContain(key);
    // The product guide is sent once, in the system prompt; the tail repeats only its facts.
    expect(Object.keys(state.productContext)).toEqual(['current']);
    expect(count(prompt(input), '"layout":{')).toBe(1);
    expect(tail(input)).not.toContain('"layout":{');
    expect(tail(input)).not.toContain(baseSkill('pbl-tutor'));
    expect(tail(input)).not.toContain(baseSkill(item.skill));
    for (const text of guidance(input)) expect(tail(input)).not.toContain(text);
  });

  it.each(STEPS)('changes the tail, never the system prompt, as the $name step goes on', (item) => {
    const entered = { ...turn(project, item), automaticEntry: true };
    const later = { ...turn(project, item, { opened: true }), automaticEntry: false };
    later.workspace.revision = 7;
    later.workspace.observedFiles = ['PLAN.md'];
    later.workspace.completeFileList = true;
    later.workspace.environment = { state: 'stopped', ready: false };
    later.workspace.evaluation = { purpose: 'compile' };
    expect(prompt(later)).toBe(prompt(entered));
    expect(teachingLiveContext(later)).not.toBe(teachingLiveContext(entered));
    expect(live(later).productContext.current).toMatchObject({
      revision: 7,
      files: { observed: ['PLAN.md'], complete: true },
      environment: { state: 'stopped', ready: false },
    });
    // How the run began is a fact of this run, so it travels with the tail too.
    const started = (input: TeachingPromptInput) => {
      const context = renderTeachingPrompt(input).initialContext;
      return JSON.parse(context.slice(context.indexOf('{')));
    };
    expect(started(entered)).toEqual({ stageKey: entered.stageKey, startedBy: 'host_step_entry' });
    expect(started(later)).toEqual({ stageKey: later.stageKey, startedBy: 'learner_message' });
  });

  it.each(STEPS)(
    'sends the same system prompt whether or not the $name step is opened or its file saved',
    (item) => {
      const prompts = new Set<string>();
      for (const opened of [false, true])
        for (const artifactSaved of [undefined, false, true])
          for (const automaticEntry of [false, true])
            prompts.add(
              prompt({ ...turn(project, item, { opened, artifactSaved }), automaticEntry }),
            );
      expect(prompts.size).toBe(1);
      // The system prompt names these facts in its rules, and reports none of them.
      const [text] = [...prompts];
      expect(text).toContain('current.exit.appearsWithThisReply');
      expect(text).not.toContain('"appearsWithThisReply"');
      expect(text).not.toContain('"artifactSaved"');
      expect(text).not.toContain('"showing"');
      expect(text).not.toContain('"openedStages"');
      // A saved plan or code changes the tail; no other step has a file to wait for.
      const unsaved = teachingLiveContext(turn(project, item));
      const saved = teachingLiveContext(turn(project, item, { artifactSaved: true }));
      expect(saved !== unsaved).toBe(item.name === 'plan' || item.name === 'code');
    },
  );
});

describe.each(projects)('the exit in the request tail for %s', (_name, project) => {
  const next = (input: TeachingPromptInput) =>
    (live(input).productContext.current.learnerActions as string[]).includes('next');

  it.each(['teaching', 'plan', 'code', 'recap'])(
    'shows the exit of the %s step once its tutor has opened it',
    (name) => {
      const before = turn(project, step(name));
      expect(next(before)).toBe(false);
      expect(exit(before)).toMatchObject({
        label: expect.any(String),
        showing: false,
        waitingFor: expect.any(String),
      });
      expect(exit(before).waitingFor).toBeTruthy();
      expect(exit(before)).not.toHaveProperty('effect');
      const after = turn(project, step(name), { opened: true });
      expect(next(after)).toBe(true);
      expect(exit(after)).toEqual({
        label: exit(before).label,
        showing: true,
        effect: expect.any(String),
      });
      expect(exit(after).effect).toBeTruthy();
      // Whether the button is showing is a live fact; the system prompt does not carry it.
      expect(prompt(after)).toBe(prompt(before));
      expect(prompt(after)).not.toContain('"showing"');
    },
  );

  it.each(['teaching', 'recap'])(
    'says the exit of the unopened %s step appears with the reply that opens it',
    (name) => {
      // The host shows the button as the opening reply lands, so that reply may name it.
      // These steps save no file, so a saved-file fact changes nothing.
      for (const artifactSaved of [undefined, false, true]) {
        const input = turn(project, step(name), { artifactSaved });
        expect(exit(input)).toEqual({
          label: expect.any(String),
          showing: false,
          appearsWithThisReply: true,
          waitingFor: 'It appears as soon as your reply opening this step has reached the learner.',
        });
        expect(next(input)).toBe(false);
      }
    },
  );

  it.each(['plan', 'code'])(
    'says the exit of the unopened %s step appears with the reply only once its file is saved',
    (name) => {
      // Without a saved file the host opens nothing, whatever the reply says.
      for (const artifactSaved of [undefined, false]) {
        const unsaved = turn(project, step(name), { artifactSaved });
        expect(exit(unsaved)).toEqual({
          label: expect.any(String),
          showing: false,
          waitingFor: `It appears once the ${name} for this step has been saved and your reply has reached the learner.`,
        });
      }
      const unsaved = turn(project, step(name));
      const saved = turn(project, step(name), { artifactSaved: true });
      expect(exit(saved)).toEqual({
        label: exit(unsaved).label,
        showing: false,
        appearsWithThisReply: true,
        waitingFor: `The ${name} for this step is saved. It appears as soon as your reply has reached the learner.`,
      });
      // Saving does not open the step, and it reaches the role only through the tail.
      expect(next(saved)).toBe(false);
      expect(prompt(saved)).toBe(prompt(unsaved));
    },
  );

  it.each(['teaching', 'plan', 'code', 'recap'])(
    'makes no promise about the exit of the %s step once it is open, while work runs or after completion',
    (name) => {
      const promised = turn(project, step(name), { artifactSaved: true });
      expect(exit(promised)).toMatchObject({ showing: false, appearsWithThisReply: true });

      const opened = turn(project, step(name), { opened: true, artifactSaved: true });
      expect(exit(opened)).toEqual({
        label: exit(promised).label,
        showing: true,
        effect: expect.any(String),
      });

      for (const isOpened of [false, true]) {
        const running = turn(project, step(name), { opened: isOpened, artifactSaved: true });
        running.workspace.evaluation = { purpose: 'compile' };
        expect(exit(running)).toEqual({
          label: exit(promised).label,
          showing: false,
          waitingFor: 'The running build or test must be collected first.',
        });
      }

      const completed = turn(project, step(name), { artifactSaved: true });
      completed.workspace.state.status = 'completed';
      expect(next(completed)).toBe(false);
      expect(exit(completed)).toMatchObject({ showing: false });
      expect(exit(completed)).not.toHaveProperty('appearsWithThisReply');
      expect(exit(completed)).not.toHaveProperty('effect');
    },
  );

  it.each(STEPS.filter((item) => ['decision', 'tests', 'test repair', 'quiz'].includes(item.name)))(
    'never says the exit of the $name step appears with a reply',
    (item) => {
      // The learner's recorded result opens these steps; no reply and no saved file does.
      for (const artifactSaved of [undefined, false, true]) {
        const input = turn(project, item, { artifactSaved });
        if (item.name === 'decision' && !input.milestone.decisions.length)
          expect(exit(input)).toMatchObject({ showing: true });
        else expect(exit(input)).toMatchObject({ showing: false, waitingFor: expect.any(String) });
        expect(exit(input)).not.toHaveProperty('appearsWithThisReply');
        expect(teachingLiveContext(input)).not.toContain('appearsWithThisReply');
      }
    },
  );

  it('shows the exit of a decision, test or quiz step once its result is recorded', () => {
    const decision = turn(project, step('decision'));
    expect(exit(decision).showing).toBe(decision.milestone.decisions.length === 0);
    decision.collected.decisions = decision.milestone.decisions.map((id) => ({
      id,
      chosen: 'recorded',
      revision: 0,
    }));
    expect(exit(decision)).toMatchObject({ showing: true, effect: expect.any(String) });

    const tests = turn(project, step('tests'));
    expect(exit(tests)).toMatchObject({ showing: false, waitingFor: expect.any(String) });
    tests.collected.tests = testRun(tests.milestone.id, 'passed');
    expect(exit(tests)).toMatchObject({ showing: true, effect: expect.any(String) });

    const quiz = turn(project, step('quiz'));
    expect(exit(quiz)).toMatchObject({ showing: false, waitingFor: expect.any(String) });
    quiz.collected.quiz = { id: 'quiz', attempt: 1, passed: true, score: 1, total: 1, wrong: [] };
    expect(exit(quiz)).toMatchObject({ showing: true, effect: expect.any(String) });

    for (const input of [decision, tests, quiz]) expect(exit(input).showing).toBe(next(input));
  });

  it.each(STEPS)('reports the exit as showing exactly when the $name step offers next', (item) => {
    for (const opened of [false, true])
      for (const artifactSaved of [undefined, false, true]) {
        const input = turn(project, item, { opened, artifactSaved });
        expect(exit(input).showing).toBe(next(input));
        expect('effect' in exit(input)).toBe(next(input));
        expect('waitingFor' in exit(input)).toBe(!next(input));
        // A button that is already showing is never also announced as about to appear.
        if (next(input)) expect(exit(input)).not.toHaveProperty('appearsWithThisReply');
      }
  });

  it('withholds the exit while a build or test is running, and says so', () => {
    const idle = turn(project, step('code'));
    const running = turn(project, step('code'), { opened: true });
    running.workspace.evaluation = { purpose: 'compile' };
    expect(exit(running)).toMatchObject({ showing: false });
    expect(exit(running)).not.toHaveProperty('effect');
    expect(exit(running).waitingFor).toMatch(/build or test/);
    expect(exit(running).waitingFor).not.toBe(exit(idle).waitingFor);
  });

  it.each(['plan', 'code'])(
    'says that the exit of the %s step accepts the saved version',
    (name) => {
      const { effect } = exit(turn(project, step(name), { opened: true }));
      expect(effect).toMatch(new RegExp(`accepts the saved ${name}\\b`, 'i'));
      expect(effect).toMatch(/as it is now/);
    },
  );

  it('promises no acceptance where the exit only moves on', () => {
    const tests = turn(project, step('tests'));
    tests.collected.tests = testRun(tests.milestone.id, 'passed');
    for (const input of [turn(project, step('teaching'), { opened: true }), tests]) {
      expect(exit(input).showing).toBe(true);
      expect(exit(input).effect).not.toMatch(/accept/i);
    }
  });

  it('labels each exit with the button that leads to the following step', () => {
    expect(exit(turn(project, step('teaching'))).label).toBe('Continue to Make your decisions');
    const destinations = ['dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'];
    for (const [index, destination] of destinations.entries()) {
      const input = turn(project, STEPS.find((item) => item.index === index)!);
      expect(exit(input).label).toBe(visibleProductLabels('en-US', destination).continue);
    }
  });

  it.each(STEPS)(
    'calls the exit of the $name step what the system prompt calls the next-step button',
    (item) => {
      const input = turn(project, item);
      expect(prompt(input)).toContain(`"continue":${JSON.stringify(exit(input).label)}`);
    },
  );

  it('reports no exit when the workbench was not observed', () => {
    const { workspace: _unobserved, ...input } = turn(project, step('teaching'));
    expect(exit(input)).toBeNull();
  });
});

describe('the last step of a project', () => {
  const locales = readdirSync('lib/i18n/locales')
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.replace(/\.json$/, ''));
  // Projects whose only milestone ends with the recap that finishes them.
  const finishing = projects.filter(([, project]) => project.definition.milestones.length === 1);

  it('has a project that ends after one milestone', () => {
    expect(finishing.map(([, project]) => project)).toContain(sample);
  });

  it('labels the exit with the interface text for finishing the project', () => {
    for (const [, project] of finishing)
      expect(exit(turn(project, step('recap'))).label).toBe('Finish project');
    expect(locales).toEqual(expect.arrayContaining(['en-US', 'zh-CN']));
    for (const uiLocale of locales) {
      const finish = JSON.parse(readFileSync(`lib/i18n/locales/${uiLocale}.json`, 'utf8')).pblV3
        .journey.finishProject;
      expect(finish).toBeTruthy();
      expect(visibleProductLabels(uiLocale, undefined, false, true).continue).toBe(finish);
    }
  });

  it('names the exit in the interface language of the learner, in the tail as in the prompt', () => {
    const teaching = turn(sample, step('teaching'), { uiLocale: 'zh-CN' });
    expect(prompt(teaching)).toContain('"continue":"进入讨论并提交决策"');
    expect(exit(teaching).label).toBe('进入讨论并提交决策');
    expect(exit(turn(sample, step('recap'), { uiLocale: 'zh-CN' })).label).toBe('完成项目');
    for (const uiLocale of locales)
      for (const [, project] of projects)
        for (const item of STEPS) {
          const input = turn(project, item, { uiLocale });
          expect(prompt(input)).toContain(`"continue":${JSON.stringify(exit(input).label)}`);
        }
  });

  it('names the exit in the interface language whatever the reply language or the state of the step', () => {
    const english = 'Continue to Understand and review the implementation';
    for (const [, project] of projects)
      for (const opened of [false, true])
        for (const artifactSaved of [undefined, false, true]) {
          const plan = (uiLocale?: string) =>
            turn(project, step('plan'), { opened, artifactSaved, uiLocale });
          expect(exit(plan('zh-CN')).label).toBe('进入理解与审阅实现');
          expect(exit(plan('en-US')).label).toBe(english);
          // An interface language the product has no text for falls back to English.
          expect(exit(plan('xx-XX')).label).toBe(english);
          // No communication setting at all is the English interface.
          const { communication: _unset, ...unset } = plan();
          expect(exit(unset).label).toBe(english);
          // The reply language is a separate setting and does not rename the button.
          const replyInChinese = {
            ...plan('en-US'),
            communication: {
              uiLocale: 'en-US',
              responseLanguage: { locale: 'zh-CN', source: 'explicit' as const },
            },
          };
          expect(exit(replyInChinese).label).toBe(english);
          const interfaceInChinese = {
            ...plan('zh-CN'),
            communication: {
              uiLocale: 'zh-CN',
              responseLanguage: { locale: 'en-US', source: 'explicit' as const },
            },
          };
          expect(exit(interfaceInChinese).label).toBe('进入理解与审阅实现');
          // The same label is what the system prompt calls the button in that interface.
          expect(prompt(plan('zh-CN'))).toContain('"continue":"进入理解与审阅实现"');
        }
  });

  it('says that the exit completes the project', () => {
    for (const [, project] of finishing) {
      const before = exit(turn(project, step('recap')));
      expect(before).toMatchObject({ showing: false });
      expect(before).not.toHaveProperty('effect');
      const { effect } = exit(turn(project, step('recap'), { opened: true }));
      expect(effect).toMatch(/completes the project/i);
    }
  });

  it('leads to the next milestone instead while another one follows', () => {
    const input = turn(sample, step('recap'), { opened: true });
    const following = { ...input.milestone, id: 'second', title: 'Second milestone' };
    const continued = {
      ...input,
      definition: { ...input.definition, milestones: [input.milestone, following] },
    };
    expect(exit(continued).label).toBe('Enter next milestone');
    expect(exit(continued).label).not.toBe(exit(input).label);
    expect(exit(continued).effect).not.toMatch(/completes the project/i);
  });
});
