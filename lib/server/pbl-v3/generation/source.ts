import 'server-only';
import { z } from 'zod';
import { validSourcePath } from '../workspace-files';
import { applicationFiles, assembleProject, fields, starterLayout, starterSchema } from './author';

// These are independently writable portions of one project. Only the compiler
// below projects a complete source into the existing runtime package format.
const text = fields.outcome;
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
const designSchema = z.strictObject({
  profile: fields.profile,
  model: z.literal(true).optional(),
  outcome: fields.outcome,
  behaviors: one(behavior),
});
export const intentSchema = z.discriminatedUnion('mode', [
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
const application = starterSchema.omit({ profile: true });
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
const parts = {
  design: designSchema,
  lesson,
  application,
  assessment: z.strictObject({ checks: one(assessmentCheck) }),
  preview: z.strictObject({ checks: one(fields.preview.safeExtend({ behaviorId: id })) }),
};
const version = { formatVersion: z.literal(1) };
const projectSourceSchema = z.strictObject({ ...version, ...parts });
const storedSourceSchema = z.strictObject(parts).partial().extend(version);
export type CompleteProjectSource = z.infer<typeof projectSourceSchema>;
export type ProjectSource = Partial<CompleteProjectSource>;
export type SourcePart = keyof typeof parts;
export type ProjectPart = SourcePart | 'decision' | 'guidance' | 'quiz';
export const partOrder = Object.keys(parts) as SourcePart[];

export function readStoredSource(raw: unknown): ProjectSource {
  return storedSourceSchema.parse(raw);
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
    if (part === 'preview' && code === 'too_big' && path.length === 1 && path[0] === 'checks')
      throw new PartError(
        part,
        'Use exactly one entry in preview.checks. Put the steps of one demo in its actions array, ending with the click that sends the request.',
      );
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
  if (part === 'application') checkApplication(next);
  if (next.design?.model && next.application) {
    try {
      applicationFiles(next.design, next.application.starter);
    } catch {
      throw new PartError('application', 'Omit the host-provided model client files.');
    }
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

export function validStarterPath(path: string) {
  return validSourcePath(path) && !/^(skills|docs|tests|rubric)(\/|$)/.test(path);
}

// Check the author's files before injecting any protected host files. A server
// and a UI alone leave the assessment author with no legal patch target.
export function checkApplication({ design, application }: ProjectSource) {
  if (!design || !application || !Object.keys(application.starter).every(validStarterPath))
    throw new PartError('application', 'Include starter files only in the application workspace.');
  const { profile } = design;
  let layout;
  try {
    layout = starterLayout({ profile, ...application });
  } catch {
    throw new PartError('application', 'Include the declared server entry and HTML in starter.');
  }
  const targets = layout.buildSources.filter((path) => !layout.isEntry(path));
  if (!targets.length)
    throw new PartError(
      'application',
      'Put the learner stub in a separate source file matching the lesson contract. Import it from the server.',
    );
  return targets;
}

export function checkPatches(
  source: ProjectSource,
  changed: 'assessment' | 'application' = 'assessment',
) {
  const { assessment, application, design } = source;
  if (!assessment || !application || !design)
    throw new PartError('assessment', 'Define the behavior and starter files before assessment.');
  const { references, negative, failsCase } = assessment.checks[0]!;
  if (failsCase > design.behaviors[0]!.cases.length)
    throw new PartError('assessment', 'Choose a 1-based failure case within the design.');
  const paths = Object.keys(references[0]!.files).sort();
  const targets = checkApplication(source);
  if (!paths.length || paths.some((p) => !targets.includes(p))) {
    throw new PartError(
      changed,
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
      changed,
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
  checkBindings(parsed.data);
  checkPatches(parsed.data);
  try {
    return assembleProject(parsed.data);
  } catch {
    throw new PartError(
      'application',
      'Cannot assemble the package. Check the entry point, protected files, source paths and declared application.',
    );
  }
}
