import 'server-only';
import { z } from 'zod';
import { assembleProject, projectDraftSchema } from './author';

// These are independently writable portions of one project. Only the compiler
// below projects a complete source into the existing runtime package format.
const fields = projectDraftSchema.shape;
const text = z.string().trim().min(1).max(2000);
export const designSchema = z.strictObject({
  profile: fields.profile,
  outcome: fields.outcome,
  learnerTask: text,
  preview: text,
  acceptance: z.array(text).min(1).max(8),
  cases: fields.cases,
});
export const intentSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('practice') }),
  z.strictObject({ mode: z.literal('unsupported') }),
  designSchema.extend({ mode: z.literal('coding') }),
]);
const lesson = projectDraftSchema.pick({
  title: true,
  intro: true,
  concepts: true,
  contract: true,
  decision: true,
  guidance: true,
  quiz: true,
});
const application = projectDraftSchema.pick({ starter: true, application: true });
const assessment = z.strictObject({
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
  assessment,
  preview: fields.preview,
};
export const projectSourceSchema = z.strictObject(parts);
export type ProjectSource = Partial<z.infer<typeof projectSourceSchema>>;
export type ProjectPart = keyof ProjectSource | 'decision' | 'guidance' | 'quiz';
export const partOrder = Object.keys(parts) as (keyof ProjectSource)[];

export class PartError extends Error {
  constructor(
    readonly part: ProjectPart,
    message: string,
  ) {
    super(message);
  }
}

export function putPart(source: ProjectSource, part: ProjectPart, input: unknown): ProjectSource {
  const nested = part === 'decision' || part === 'guidance' || part === 'quiz';
  const schema = nested ? lesson.shape[part] : parts[part];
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
  if (nested && !source.lesson) throw new PartError('lesson', 'Write the lesson first.');
  const next: ProjectSource = nested
    ? { ...source, lesson: { ...source.lesson!, [part]: parsed.data } }
    : { ...source, [part]: parsed.data };
  if (part === 'lesson' || part === 'quiz') {
    if (next.lesson!.quiz.some((q) => q.answer >= q.options.length))
      throw new PartError(part, 'Each answer is a zero-based option index.');
  }
  if (part === 'application') {
    const { starter, application: app } = next.application!;
    if (!Object.hasOwn(starter, app.frontendPath))
      throw new PartError(part, 'Include the declared frontend in starter.');
  }
  if (part === 'assessment') checkPatches(next);
  return next;
}

function checkPatches(source: ProjectSource) {
  const { assessment, application, design } = source;
  if (!assessment || !application || !design)
    throw new PartError('assessment', 'Define the behavior and starter files before assessment.');
  const { references, negative, failsCase } = assessment;
  if (failsCase > design.cases.length)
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
  checkPatches(parsed.data);
  const { references, negative, failsCase, check } = assessment;
  try {
    const candidate = assembleProject(
      {
        profile: design.profile,
        outcome: design.outcome,
        ...lesson,
        ...application,
        reference: references[0]!.files,
        negative,
        check,
        preview,
      },
      design,
    );
    return { ...candidate, alternatives: references.slice(1), failsCase };
  } catch {
    throw new PartError(
      'application',
      'Cannot assemble the package. Check the entry point, protected files, source paths and declared application.',
    );
  }
}
