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
export const files = z.record(file, source);
export const previewCheck = z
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
export const projectDraftSchema = z.strictObject({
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
});

export type StarterInputs = Pick<
  z.infer<typeof projectDraftSchema>,
  'profile' | 'starter' | 'application'
>;

export type VerificationInputs = Pick<ReturnType<typeof validateProjectPackage>, 'project'> &
  Pick<z.infer<typeof projectDraftSchema>, 'reference' | 'negative' | 'preview'> & {
    alternatives?: { id: string; method: string; files: Record<string, string> }[];
    /** One-based index of the behavior case the incorrect implementation must fail. */
    failsCase?: number;
  };

export function starterLayout({ profile, starter, application }: StarterInputs) {
  const java = profile === 'java';
  const buildSources = Object.keys(starter)
    .filter((path) => path.endsWith(java ? '.java' : '.py'))
    .sort();
  const entry = java ? application.entry.replaceAll('.', '/') + '.java' : application.entry;
  const entryPath = buildSources.find(
    (path) => path === entry || (java && path.endsWith('/' + entry)),
  );
  if (!entryPath || !Object.hasOwn(starter, application.frontendPath))
    throw new Error('Include the application entry and HTML in starter only.');
  const argv = java
    ? ['java', '-cp', JAVA_APPLICATION_CLASSES, application.entry]
    : ['python3', application.entry];
  return { buildSources, entryPath, argv };
}

export function assembleProject(
  input: unknown,
  design?: {
    learnerTask: string;
    preview: string;
    acceptance: string[];
    cases: z.infer<typeof projectDraftSchema>['cases'];
  },
  binding?: { milestoneId: string; decisionId: string; sourceHash: string },
) {
  // Repairs change code, never the examples against which it is judged.
  const draft = projectDraftSchema.parse(
    design && input && typeof input === 'object' ? { ...input, cases: design.cases } : input,
  );
  const {
    profile,
    starter,
    reference,
    negative,
    preview,
    application,
    guidance,
    title,
    intro,
    outcome,
    concepts,
  } = draft;
  // Preserve the agreed learner-visible behaviors across repair attempts and
  // share them with every teaching role, even when the author rewrites files.
  const contract = design
    ? [design.learnerTask, draft.contract, design.preview, ...design.acceptance].join('\n\n')
    : draft.contract;
  const java = profile === 'java';
  const editable = Object.keys(reference).sort();
  const { buildSources, entryPath, argv: applicationArgv } = starterLayout(draft);
  const protectedPaths = Object.keys(starter)
    .filter((path) => !Object.hasOwn(reference, path))
    .sort();
  if (!protectedPaths.includes(application.frontendPath) || !protectedPaths.includes(entryPath))
    throw new Error('Include the application entry and HTML in starter only.');
  if (
    !editable.length ||
    editable.length !== Object.keys(negative).length ||
    editable.every((path) => negative[path] === starter[path]) ||
    editable.every((path) => negative[path] === reference[path]) ||
    editable.some(
      (path) =>
        !buildSources.includes(path) ||
        !Object.hasOwn(negative, path) ||
        reference[path] === starter[path],
    )
  )
    throw new Error('Supply distinct solutions replacing exactly the same learner source files.');

  const check = java ? 'tests/Check.java' : 'tests/check.py';
  const milestoneId = binding?.milestoneId ?? 'm1';
  const decisionId = binding?.decisionId ?? 'approach';
  const evaluation = `tests/${milestoneId}.json`;
  const brief = 'docs/brief.md';
  const skill = 'skills/SKILL.md';
  const files: Record<string, string> = {
    'skeleton/PLAN.md': '',
    [brief]: contract,
    [skill]: outcome,
    [check]: draft.check,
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
      ...draft.cases.map((c, i) => ({ ...c, id: `case-${i + 1}`, argv })),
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
        ...(binding && { binding }),
        decision: draft.decision,
        quiz: draft.quiz,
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
        desc: draft.decision.tradeoff,
        decisionPrompt: draft.decision.prompt,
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
        quiz: draft.quiz,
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
            reads: ['contract', 'decisions.chosen'],
            writes: 'plan',
            skill: 'planner-plan-review',
            planUpdateMode: 'incremental',
            reviewRequired: true,
            studentActions: ['chat', 'edit', 'next'],
          },
          {
            kind: 'produce',
            agent: 'coder',
            reads: ['contract', 'decisions.chosen', 'plan'],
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
    offline: true,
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
  return { ...installed, reference, negative, preview };
}
