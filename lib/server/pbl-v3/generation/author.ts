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
const source = z
  .string()
  .min(1)
  .max(64000)
  .refine((value) => !!value.trim() && !value.includes('\0'));
const file = z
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

export type VerificationInputs = Pick<ReturnType<typeof validateProjectPackage>, 'project'> &
  Pick<z.infer<typeof projectDraftSchema>, 'reference' | 'negative' | 'preview'>;

export function authorInstructions() {
  return `Return exactly one JSON object with these fields. All paths are relative to the workspace.
profile ("python3" or "java") matching the requested design, title, intro (objective), outcome (observable result), concepts (array of short strings), contract (learner files, functions, input/output example, acceptance criteria and edge behavior).
decision: {prompt, tradeoff}. One open implementation decision requiring a rationale. All reasonable approaches must satisfy the same observable contract. Put all required questions here.
guidance: {discussion, plan, implementation, recap}. Write project-specific teaching notes for each: teach the concept and tradeoff, link the decision to a plan, connect editable paths to visible behavior, reflect on actual evidence. No platform roles, controls, tools, flow rules, private checks or solutions.
quiz: [{q, options: string[], answer: zero-based index, explain}]. Check transfer of the learned concepts.
starter, reference, negative: each a JSON object mapping paths to full source strings. Design the project layout for this task. starter contains the entire launchable project except PLAN.md. reference replaces only learner code files with a working solution. negative replaces those same files with a plausible incorrect solution. Neither patch touches the server or UI. All three compile and run. Starter and incorrect code return wrong outputs without throwing or hanging.
application: {entry, frontendPath, port, healthPath}. entry is a Python script path or fully qualified Java main class, port an integer 1024..65535 except 49983. Use standard libraries only. Bind 0.0.0.0 and return HTTP 200 on the health path. No dependencies, external requests, credentials or install steps.
frontendPath names a complete standalone starter .html document with inline CSS and JS tailored to the task. Use same-origin fetch to the server which calls learner code. Render the result and useful initial/error states. No simulated results.
preview: {method: "GET" or "POST", path: "/..." including query, body: JSON string only for POST, expected: distinctive response substring, actions: [{selector: CSS selector, value?: text to fill, omit for click}], visible: distinctive text rendered after interaction}. The same HTTP request and 1-8 UI actions ending in a click must succeed with 2xx and no script errors on both starter and reference. Only the reference returns and displays the expected result.
check: source text for a private program reading stdin, calling the same learner code and printing the actual result. For Python use imports from the workspace root. For Java use a public Check class in the default package. No server startup, network, verdicts or embedded answers.
The host supplies design.cases unchanged. Do not emit cases or disclose them in the project. The check program must read the given input format and print the computed output in the specified format including newlines. Both starter and negative must fail via output mismatch.`;
}

export function assembleProject(
  input: unknown,
  design?: {
    learnerTask: string;
    preview: string;
    acceptance: string[];
    cases: z.infer<typeof projectDraftSchema>['cases'];
  },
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
  const buildSources = Object.keys(starter)
    .filter((path) => path.endsWith(java ? '.java' : '.py'))
    .sort();
  const protectedPaths = Object.keys(starter)
    .filter((path) => !Object.hasOwn(reference, path))
    .sort();
  const entry = java ? application.entry.replaceAll('.', '/') + '.java' : application.entry;
  if (
    !protectedPaths.includes(application.frontendPath) ||
    !protectedPaths.some((path) => path === entry || (java && path.endsWith('/' + entry)))
  )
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
  const evaluation = 'tests/m1.json';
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
      stage: `m1:${i}`,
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
        id: 'approach',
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
        id: 'm1',
        type: 'task',
        title,
        goal: outcome,
        contract,
        deliverables: editable,
        teaching: { purpose: intro, concepts, targetOutcome: outcome },
        tests: [check],
        decisions: ['approach'],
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
    evaluations: { m1: evaluation },
    application: {
      title,
      description: outcome,
      frontendPath: application.frontendPath,
      port: application.port,
      healthPath: application.healthPath,
      argv: java
        ? ['java', '-cp', JAVA_APPLICATION_CLASSES, application.entry]
        : ['python3', application.entry],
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
