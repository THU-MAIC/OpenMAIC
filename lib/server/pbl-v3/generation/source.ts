import 'server-only';
import { z } from 'zod';
import { canonicalJson, sha256 } from '../project-package';
import { assembleProject, projectDraftSchema } from './author';

// These are independently writable portions of one project. Only the compiler
// below projects a complete source into the existing runtime package format.
const fields = projectDraftSchema.shape;
const text = z.string().trim().min(1).max(2000);
// Cardinalities are a compiler capability, not the shape of the author format.
// Always reject overflow so an unsupported branch cannot disappear at publication.
const id = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/)
  .refine((value) => !Object.hasOwn(Object.prototype, value));
const one = <T extends z.ZodType>(schema: T) => z.array(schema).length(1);
const behavior = z.strictObject({
  id,
  learnerTask: text,
  preview: text,
  acceptance: z.array(text).min(1).max(8),
  cases: fields.cases,
});
export const designSchema = z.strictObject({
  profile: fields.profile,
  outcome: fields.outcome,
  behaviors: one(behavior),
});
export const intentSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('practice') }),
  z.strictObject({ mode: z.literal('unsupported') }),
  designSchema.extend({ mode: z.literal('coding') }),
]);
const decision = fields.decision.extend({ id });
const milestone = z.strictObject({
  id,
  behaviorIds: one(id),
  decisions: one(decision),
  contract: fields.contract,
  guidance: fields.guidance,
  quiz: fields.quiz,
});
const lesson = z.strictObject({
  title: fields.title,
  intro: fields.intro,
  concepts: fields.concepts,
  milestones: one(milestone),
});
const application = projectDraftSchema.pick({ starter: true, application: true });
const assessmentCheck = z.strictObject({
  behaviorId: id,
  references: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1).max(64),
        method: text,
        files: fields.reference,
      }),
    )
    .min(1)
    .max(3),
  negative: fields.negative,
  failsCase: z.number().int().positive(),
  check: fields.check,
});
export const parts = {
  design: designSchema,
  lesson,
  application,
  assessment: z.strictObject({ checks: one(assessmentCheck) }),
  preview: z.strictObject({ checks: one(fields.preview.safeExtend({ behaviorId: id })) }),
};
export const projectSourceSchema = z.strictObject({ formatVersion: z.literal(1), ...parts });
export type ProjectSource = Partial<z.infer<typeof projectSourceSchema>>;
export type ProjectPart = keyof typeof parts | 'decision' | 'guidance' | 'quiz';
export const partOrder = Object.keys(parts) as (keyof typeof parts)[];

/** Interpret early unversioned drafts in memory. Never rewrite an installed package. */
export function readStoredSource(raw: unknown): ProjectSource {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid author source.');
  if ('formatVersion' in raw || !Object.keys(raw).length)
    return projectSourceSchema.partial().parse(raw);
  const old = z
    .strictObject({
      design: behavior
        .omit({ id: true })
        .extend({ profile: fields.profile, outcome: fields.outcome }),
      lesson: lesson.omit({ milestones: true }).extend({
        contract: fields.contract,
        guidance: fields.guidance,
        quiz: fields.quiz,
        decision: fields.decision,
      }),
      application,
      assessment: assessmentCheck.omit({ behaviorId: true }),
      preview: fields.preview,
    })
    .partial()
    .parse(raw);
  const upgraded: ProjectSource = { formatVersion: 1 };
  const behaviorId = 'result';
  if (old.design) {
    const { profile, outcome, ...rest } = old.design;
    upgraded.design = { profile, outcome, behaviors: [{ id: behaviorId, ...rest }] };
  }
  if (old.lesson) {
    const { title, intro, concepts, decision, ...rest } = old.lesson;
    upgraded.lesson = {
      title,
      intro,
      concepts,
      milestones: [
        {
          id: 'm1',
          behaviorIds: [behaviorId],
          decisions: [{ id: 'approach', ...decision }],
          ...rest,
        },
      ],
    };
  }
  if (old.application) upgraded.application = old.application;
  if (old.assessment) upgraded.assessment = { checks: [{ behaviorId, ...old.assessment }] };
  if (old.preview) upgraded.preview = { checks: [{ behaviorId, ...old.preview }] };
  return upgraded;
}

export class PartError extends Error {
  constructor(
    readonly part: ProjectPart,
    message: string,
  ) {
    super(message);
  }
}

export function putPart(source: ProjectSource, part: ProjectPart, input: unknown): ProjectSource {
  if (part !== 'design' && !source.design)
    throw new PartError('design', 'Start with the project design.');
  if (part !== 'design' && part !== 'lesson' && !source.lesson)
    throw new PartError('lesson', 'Define the lesson and learner file contract first.');
  if ((part === 'assessment' || part === 'preview') && !source.application)
    throw new PartError('application', 'Write the application before checking its behavior.');
  const nested = { decision, guidance: fields.guidance, quiz: fields.quiz };
  const schema =
    part === 'decision' || part === 'guidance' || part === 'quiz' ? nested[part] : parts[part];
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const { path, code } = parsed.error.issues[0]!;
    // Never embed input values or arbitrary object keys into diagnostics.
    const field = path
      .filter(
        (p) =>
          typeof p === 'number' ||
          Object.hasOwn(fields, p) ||
          [
            'behaviors',
            'behaviorId',
            'behaviorIds',
            'milestones',
            'decisions',
            'checks',
            'learnerTask',
            'acceptance',
            'references',
            'method',
            'files',
            'id',
            'failsCase',
            'actions',
            'selector',
            'visible',
            'expected',
            'answer',
            'options',
            'prompt',
            'tradeoff',
          ].includes(String(p)),
      )
      .join('.');
    throw new PartError(
      part,
      `Invalid ${part}${field ? '.' + field : ''} (${code}). Check the requested fields.`,
    );
  }
  const next: ProjectSource = { ...source, formatVersion: 1 };
  if (part === 'decision' || part === 'guidance' || part === 'quiz') {
    const current = source.lesson!.milestones[0]!;
    if (part === 'decision') {
      const replacement = decision.parse(parsed.data);
      if (current.decisions[0]!.id !== replacement.id)
        throw new PartError(part, 'Use the existing decision ID.');
      next.lesson = { ...source.lesson!, milestones: [{ ...current, decisions: [replacement] }] };
    } else {
      next.lesson = { ...source.lesson!, milestones: [{ ...current, [part]: parsed.data }] };
    }
  } else Object.assign(next, { [part]: parsed.data });
  const oldLesson = source.lesson?.milestones[0];
  const updated = next.lesson?.milestones[0];
  if (
    part === 'design' &&
    source.design &&
    source.design.behaviors[0]!.id !== next.design!.behaviors[0]!.id
  )
    throw new PartError(part, 'Keep the existing behavior ID.');
  if (
    updated &&
    oldLesson &&
    (oldLesson.id !== updated.id || oldLesson.decisions[0]!.id !== updated.decisions[0]!.id)
  )
    throw new PartError(part, 'Keep the existing milestone and decision IDs.');
  checkBindings(next, part);
  if (part === 'application') {
    const { starter, application: app } = next.application!;
    if (!Object.hasOwn(starter, app.frontendPath))
      throw new PartError(part, 'Include the declared frontend in starter.');
  }
  if (part === 'assessment') checkPatches(next);
  return next;
}

function checkBindings(
  { design, lesson, assessment, preview }: ProjectSource,
  changed?: ProjectPart,
) {
  const behaviorId = design!.behaviors[0]!.id;
  const unit = lesson?.milestones[0];
  if (unit && unit.behaviorIds[0] !== behaviorId)
    throw new PartError('lesson', 'Use the behavior ID from the design.');
  if (unit?.quiz.some((q) => q.answer >= q.options.length))
    throw new PartError(
      changed === 'quiz' ? 'quiz' : 'lesson',
      'Each answer is a zero-based option index.',
    );
  for (const [part, block] of [
    ['assessment', assessment],
    ['preview', preview],
  ] as const) {
    if (block && block.checks[0]!.behaviorId !== behaviorId)
      throw new PartError(part, 'Use the behavior ID from the design.');
  }
}

function checkPatches(source: ProjectSource) {
  const { assessment, application, design } = source;
  if (!assessment || !application || !design)
    throw new PartError('assessment', 'Define the behavior and starter files before assessment.');
  const { references, negative, failsCase } = assessment.checks[0]!;
  if (failsCase > design.behaviors[0]!.cases.length)
    throw new PartError('assessment', 'Choose a 1-based failure case within the design.');
  const paths = Object.keys(references[0]!.files).sort();
  const ext = design.profile === 'java' ? '.java' : '.py';
  const entry =
    design.profile === 'java'
      ? application.application.entry.replaceAll('.', '/') + '.java'
      : application.application.entry;
  if (
    !paths.length ||
    paths.some(
      (p) =>
        !p.endsWith(ext) ||
        !Object.hasOwn(application.starter, p) ||
        p === entry ||
        (design.profile === 'java' && p.endsWith('/' + entry)),
    )
  ) {
    throw new PartError(
      'assessment',
      'Only replace learner source files from starter. Keep the server and UI unchanged.',
    );
  }
  const patches = [...references.map((r) => r.files), negative];
  if (
    new Set(references.map((r) => r.id)).size !== references.length ||
    patches.some(
      (p) => Object.keys(p).length !== paths.length || paths.some((k) => !Object.hasOwn(p, k)),
    ) ||
    references.some((r) => paths.some((k) => r.files[k] === application.starter[k])) ||
    new Set([...patches, application.starter].map((p) => JSON.stringify(paths.map((k) => p[k]))))
      .size !==
      patches.length + 1
  ) {
    throw new PartError(
      'assessment',
      'Supply distinct reference IDs and implementations and one counterexample, replacing exactly the same learner paths.',
    );
  }
}

/** Runtime receives the executable behavior checks. Proofs stay on the author side. */
export function compileSource(source: ProjectSource) {
  const parsed = projectSourceSchema.safeParse(source);
  if (!parsed.success) {
    const part = partOrder.find((p) => !parts[p].safeParse(source[p]).success) ?? 'design';
    throw new PartError(part, `Missing or invalid ${part}.`);
  }
  const { design, lesson, application, assessment, preview } = parsed.data;
  checkBindings(parsed.data);
  checkPatches(parsed.data);
  const { references, negative, failsCase, check } = assessment.checks[0]!;
  const unit = lesson.milestones[0]!;
  const choice = unit.decisions[0]!;
  const { behaviorId: _behaviorId, ...interaction } = preview.checks[0]!;
  try {
    const candidate = assembleProject(
      {
        profile: design.profile,
        outcome: design.outcome,
        title: lesson.title,
        intro: lesson.intro,
        concepts: lesson.concepts,
        contract: unit.contract,
        guidance: unit.guidance,
        quiz: unit.quiz,
        decision: { prompt: choice.prompt, tradeoff: choice.tradeoff },
        ...application,
        reference: references[0]!.files,
        negative,
        check,
        preview: interaction,
      },
      design.behaviors[0]!,
      {
        milestoneId: unit.id,
        decisionId: choice.id,
        sourceHash: sha256(canonicalJson(parsed.data)),
      },
    );
    return { ...candidate, alternatives: references.slice(1), failsCase };
  } catch {
    throw new PartError(
      'application',
      'Cannot assemble the package. Check the entry point, protected files, source paths and declared application.',
    );
  }
}
