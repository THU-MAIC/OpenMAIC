import 'server-only';
import { z } from 'zod';
import type { projectSchema } from '@/lib/pbl/v3/domain/project/project-schema';
import { safeProjectPath } from '@/lib/pbl/v3/package-policy';
import { JAVA_APPLICATION_CLASSES } from '../application-command';
import {
  canonicalJson,
  indexProjectFiles,
  sha256,
  validateProjectPackage,
  type ProjectDescriptor,
} from '../project-package';
import { modelClientFiles } from './model-client';
import type { CompleteProjectSource } from './source';

const prose = z.string().trim().min(1).max(2000);
export const source = z
  .string()
  .min(1)
  .max(64000)
  .refine((value) => !!value.trim() && !value.includes('\0'));
export const file = z
  .string()
  .refine(
    (name) =>
      safeProjectPath(name) &&
      !name.startsWith('-') &&
      name !== 'PLAN.md' &&
      !Object.hasOwn(Object.prototype, name),
    'Use a workspace-relative file name',
  );
const files = z.record(file, source);
const previewCheck = z
  .strictObject({
    method: z.enum(['GET', 'POST']),
    path: z
      .string()
      .max(512)
      .regex(/^\/(?!\/|__openmaic_)[a-zA-Z0-9._~?&=%/+,-]*$/),
    body: z.string().max(4096).optional(),
    expected: prose,
    actions: z
      .array(
        z.strictObject({
          selector: z.string().trim().min(1).max(160),
          value: z.string().max(1024).optional(),
        }),
      )
      .min(1)
      .max(8),
    visible: prose,
  })
  .refine((p) => p.actions.at(-1)?.value === undefined, 'Finish preview actions with a click')
  .refine((p) => {
    if (p.method === 'GET') return p.body === undefined;
    if (!p.body) return false;
    try {
      JSON.parse(p.body);
      return true;
    } catch {
      return false;
    }
  }, 'POST requires a JSON body and GET omits it');

// Only project content comes from the author. The host owns all execution commands,
// resource locations, checksums, stage transitions and teaching bindings.
export const fields = {
  profile: z.enum(['python3', 'java']),
  title: prose.max(100),
  intro: prose,
  outcome: prose,
  concepts: z.array(prose.max(240)).min(1).max(8),
  contract: prose,
  decision: z.strictObject({ prompt: prose, tradeoff: prose }),
  guidance: z.strictObject({ discussion: prose, plan: prose, implementation: prose, recap: prose }),
  quiz: z
    .array(
      z.strictObject({
        q: prose,
        options: z
          .array(prose)
          .min(2)
          .refine((values) => new Set(values).size === values.length),
        answer: z.number().int().nonnegative(),
        explain: prose,
      }),
    )
    .min(1),
  starter: files,
  reference: files,
  negative: files,
  application: z.strictObject({
    entry: file,
    frontendPath: file.endsWith('.html'),
    port: z
      .number()
      .int()
      .min(1024)
      .max(65535)
      .refine((port) => port !== 49983),
    healthPath: z
      .string()
      .regex(/^\/[a-zA-Z0-9_/-]*$/)
      .max(200),
  }),
  preview: previewCheck,
  check: source,
  cases: z
    .array(
      z.strictObject({
        label: prose.max(160),
        stdin: z.string().max(4096),
        stdout: z.string().min(1).max(4096),
      }),
    )
    .min(2)
    .max(8)
    .refine(
      (items) => new Set(items.map((c) => c.stdin)).size === items.length,
      'Use distinct inputs.',
    ),
};

export const starterSchema = z.strictObject({
  profile: fields.profile,
  starter: fields.starter,
  application: fields.application,
});
export type StarterInputs = z.infer<typeof starterSchema>;
export type VerificationInputs = Pick<
  ReturnType<typeof assembleProject>,
  'project' | 'reference' | 'negative' | 'preview' | 'alternatives' | 'failsCase'
>;

export function starterLayout({ profile, starter, application }: StarterInputs) {
  const java = profile === 'java';
  const buildSources = Object.keys(starter)
    .filter((path) => path.endsWith(java ? '.java' : '.py'))
    .sort();
  const entry = java ? application.entry.replaceAll('.', '/') + '.java' : application.entry;
  const isEntry = (path: string) => path === entry || (java && path.endsWith('/' + entry));
  const entryPath = buildSources.find(isEntry);
  if (!entryPath || !Object.hasOwn(starter, application.frontendPath))
    throw new Error('Include the application entry and HTML in starter only.');
  const argv = java
    ? ['java', '-cp', JAVA_APPLICATION_CLASSES, application.entry]
    : ['python3', application.entry];
  return { buildSources, entryPath, isEntry, argv };
}

export function applicationFiles(
  design: CompleteProjectSource['design'],
  app: StarterInputs['starter'],
) {
  if (!design.model) return app;
  const client = modelClientFiles(design.profile);
  if (Object.keys(client).some((name) => Object.hasOwn(app, name)))
    throw new Error('Reserved project model files.');
  return { ...app, ...client };
}

export function assembleProject(source: CompleteProjectSource) {
  const { profile, outcome } = source.design;
  const behavior = source.design.behaviors[0]!;
  const { title, intro, concepts } = source.lesson;
  const unit = source.lesson.milestones[0]!;
  const { guidance, quiz, id: milestoneId } = unit;
  const { id: decisionId, ...decision } = unit.decisions[0]!;
  const { application } = source.application;
  const starter = applicationFiles(source.design, source.application.starter);
  const { references, negative, check: checkSource, failsCase } = source.assessment.checks[0]!;
  const reference = references[0]!.files;
  const { behaviorId: _behaviorId, ...preview } = source.preview.checks[0]!;
  // Assessment edits cannot redefine the behavior or its expected results.
  const contract = [
    behavior.learnerTask,
    unit.contract,
    behavior.preview,
    ...behavior.acceptance,
  ].join('\n\n');
  const java = profile === 'java';
  const editable = Object.keys(reference).sort();
  const {
    buildSources,
    entryPath,
    argv: applicationArgv,
  } = starterLayout({ profile, starter, application });
  const protectedPaths = Object.keys(starter)
    .filter((path) => !Object.hasOwn(reference, path))
    .sort();
  if (!protectedPaths.includes(application.frontendPath) || !protectedPaths.includes(entryPath))
    throw new Error('Include the application entry and HTML in starter only.');
  const check = java ? 'tests/Check.java' : 'tests/check.py';
  const evaluation = `tests/${milestoneId}.json`;
  const brief = 'docs/brief.md';
  const skill = 'skills/SKILL.md';
  const files: Record<string, string> = {
    'skeleton/PLAN.md': '',
    [brief]: contract,
    [skill]: outcome,
    [check]: checkSource,
  };
  for (const [name, text] of Object.entries(starter)) files[`skeleton/${name}`] = text;

  const roles = ['discussion', 'planner', 'coder', 'mentor'] as const;
  const notes = [guidance.discussion, guidance.plan, guidance.implementation, guidance.recap];
  const teaching = roles.map((role, i) => {
    const name = `A-${role}.md`;
    const path = `skills/${name}`;
    files[path] = notes[i]!;
    return {
      stage: `${milestoneId}:${i}`,
      role,
      entrypoint: skill,
      sections: [{ name, path }],
      documents: [brief],
    };
  });

  const argv = java
    ? ['java', '-cp', '{build}', 'Check']
    : [
        'python3',
        '-I',
        '-c',
        "import runpy,sys; sys.path.insert(0, '.'); runpy.run_path(sys.argv[1], run_name='__main__')",
        '{resources}/' + check,
      ];
  files[evaluation] = canonicalJson({
    ...(java && {
      prepare: [
        'javac',
        '-encoding',
        'UTF-8',
        '-d',
        '{build}',
        ...buildSources,
        '{resources}/' + check,
      ],
    }),
    cases: [
      // Guard the prebuilt UI and adapter as well as testing learner behavior.
      {
        id: 'protected',
        label: 'Application support files',
        argv: [
          'python3',
          '-I',
          '-c',
          'import hashlib,json,pathlib,sys; [print(hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()) for p in json.load(sys.stdin)]',
        ],
        stdin: JSON.stringify(protectedPaths),
        stdout: protectedPaths.map((path) => sha256(starter[path]) + '\n').join(''),
      },
      ...behavior.cases.map((c, i) => ({ ...c, id: `case-${i + 1}`, argv })),
    ],
  });

  const id =
    'project-' +
    sha256(
      canonicalJson({
        files,
        profile,
        title,
        intro,
        concepts,
        application,
        editable,
        // Distinguish author revisions even when only their private proofs differ.
        binding: { milestoneId, decisionId, sourceHash: sha256(canonicalJson(source)) },
        decision,
        quiz,
      }),
    ).slice(0, 24);
  const version = '1.0.0';
  const agent = { systemPrompt: '{{seed}}', tools: [] };
  const definition: z.input<typeof projectSchema> = {
    id,
    title,
    language: java ? 'Java' : 'Python',
    providerRef: 'host',
    paths: {
      requirements: 'docs',
      pedagogy: 'skills',
      skeleton: 'skeleton',
      tests: 'tests',
      rubric: 'rubric',
    },
    protectedPaths,
    testing: { runCmd: 'host', reportPath: 'report', reportFormat: 'exit-code' },
    agents: {
      commonRules: outcome,
      discussion: agent,
      planner: agent,
      coder: agent,
      mentor: agent,
    },
    intro: { say: intro },
    presentation: { hero: { description: intro, finishedWork: outcome, gains: concepts } },
    visibility: {
      roleViews: { discussion: [brief], planner: [brief], coder: [brief] },
      answerKeys: [],
      testSupport: [check],
    },
    decisions: [
      {
        id: decisionId,
        kind: 'implementation',
        desc: decision.tradeoff,
        decisionPrompt: decision.prompt,
        responseType: 'text',
        requiresRationale: true,
        options: [],
        rubricAnchor: contract,
        gatesGlobs: editable,
      },
    ],
    milestones: [
      {
        id: milestoneId,
        type: 'task',
        title,
        goal: outcome,
        contract,
        deliverables: editable,
        teaching: { purpose: intro, concepts, targetOutcome: outcome },
        tests: [check],
        decisions: [decisionId],
        quiz,
        stages: [
          {
            kind: 'dialogue',
            agent: 'discussion',
            say: intro,
            reads: ['contract', 'decisions'],
            collects: 'decisions',
            studentActions: ['chat', 'decide', 'next'],
          },
          {
            kind: 'produce',
            agent: 'planner',
            reads: ['contract', 'decisions.chosen', 'plan'],
            writes: 'plan',
            skill: 'planner-plan-review',
            planUpdateMode: 'incremental',
            reviewRequired: true,
            studentActions: ['chat', 'edit', 'next'],
          },
          {
            kind: 'produce',
            agent: 'coder',
            reads: ['contract', 'decisions.chosen', 'plan', 'code'],
            writes: 'code',
            skill: 'coder-implementation-review',
            compileBeforeReview: true,
            reviewRequired: true,
            evaluation: { capabilityIds: ['exit-code'], evaluatorRefs: [check] },
            studentActions: ['chat', 'edit', 'next'],
          },
          {
            kind: 'mentor_say',
            agent: 'mentor',
            say: guidance.recap,
            skill: 'recap',
            reads: ['decisions.chosen', 'plan', 'code'],
            studentActions: ['chat', 'next'],
          },
        ],
      },
    ],
  };
  const runtime: ProjectDescriptor['runtime'] = {
    profile,
    ...(source.design.model ? { model: true as const } : { offline: true as const }),
    sourceRoots: [],
    buildSources,
    assessmentWorkspace: 'snapshot',
    evaluations: { [milestoneId]: evaluation },
    application: {
      title,
      description: outcome,
      frontendPath: application.frontendPath,
      port: application.port,
      healthPath: application.healthPath,
      argv: applicationArgv,
    },
  };
  files['project.json'] = canonicalJson({
    formatVersion: 1,
    id,
    version,
    definition,
    runtime,
    teaching,
  });
  const installed = validateProjectPackage(indexProjectFiles(id, version, files));
  return {
    ...installed,
    reference,
    negative,
    preview,
    alternatives: references.slice(1),
    failsCase,
  };
}
