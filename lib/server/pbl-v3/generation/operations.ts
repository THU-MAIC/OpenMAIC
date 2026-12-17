import 'server-only';
import type { AICallFn } from '@openmaic/generation';
import { installGeneratedProjectPackage } from '../project-resolver';
import { file, source as fileText } from './author';
import {
  DraftConflict,
  markVerified,
  readDraft,
  saveDraft,
  type DraftRecord,
  type DraftScope,
} from './draft-store';
import { CodingProjectError } from './error';
import type { ProjectContext } from './generate';
import { authorPart } from './parts';
import {
  compileSource,
  PartError,
  partOrder,
  type ProjectPart,
  type ProjectSource,
} from './source';
import {
  InvalidCandidate,
  ProjectVerificationUnavailable,
  runnableProjectsAvailable,
  verifyProject,
  verifyStarter,
} from './verify';

export type { ProjectPart };
type Check = 'build' | 'tests' | 'preview' | 'all';
export type ProjectOperation =
  | { action: 'read'; part?: ProjectPart; path?: string }
  | { action: 'write'; revision: number; part: ProjectPart; instruction: string }
  | { action: 'file'; revision: number; path: string; text: string }
  | { action: 'check'; revision: number; scope: Check };

export function requireRevision(record: DraftRecord, revision: number) {
  if (record.revision !== revision) throw new DraftConflict();
}

export async function requireRuntime(ownerId: string) {
  if (!(await runnableProjectsAvailable({ ownerId })))
    throw new CodingProjectError(
      'Coding projects require an agent with tool calling, a configured sandbox, preview and checkpoints. Check the configuration and retry.',
      'PROJECT_UNAVAILABLE',
    );
}

/** Only these read projections may be sent to workbench tools and their replay log. */
function inspect(source: ProjectSource, op: Extract<ProjectOperation, { action: 'read' }>) {
  const { part, path } = op;
  if (path !== undefined) {
    const starter = source.application?.starter;
    if (!file.safeParse(path).success || !starter || !Object.hasOwn(starter, path))
      throw new PartError('application', 'Choose a file in the starter.');
    return { path, text: starter[path] };
  }
  if (!part) return {};
  const { design, lesson, application, assessment, preview } = source;
  const quiz = lesson?.quiz.map(({ q, options }) => ({ q, options }));
  switch (part) {
    case 'design':
      return {
        part,
        value: design && {
          profile: design.profile,
          outcome: design.outcome,
          learnerTask: design.learnerTask,
          preview: design.preview,
          acceptance: design.acceptance,
          caseCount: design.cases.length,
        },
      };
    case 'lesson':
      return { part, value: lesson && { ...lesson, quiz } };
    case 'decision':
    case 'guidance':
      return { part, value: lesson?.[part] };
    case 'quiz':
      return { part, value: quiz };
    case 'application':
      return {
        part,
        value: application && {
          ...application.application,
          paths: Object.keys(application.starter),
        },
      };
    case 'assessment':
      return {
        part,
        value: assessment && {
          referenceCount: assessment.references.length,
          learnerPaths: Object.keys(assessment.references[0]!.files),
        },
      };
    case 'preview':
      return {
        part,
        value: preview && { method: preview.method, actionCount: preview.actions.length },
      };
  }
}

function status({ source, revision, verified }: DraftRecord) {
  return { revision, verified, missing: partOrder.filter((part) => !source[part]) };
}

export async function writePart(
  scope: DraftScope,
  current: DraftRecord,
  part: ProjectPart,
  instruction: string,
  aiCall: AICallFn,
  context: ProjectContext,
  signal?: AbortSignal,
) {
  const next = await authorPart(current.source, part, instruction, context, aiCall, signal);
  signal?.throwIfAborted();
  return saveDraft(scope, current.revision, next);
}

export async function checkRevision(
  scope: DraftScope,
  current: DraftRecord,
  check: Check,
  signal?: AbortSignal,
) {
  const { source, revision } = current;
  signal?.throwIfAborted();
  if (check === 'build') {
    if (!source.design || !source.application)
      throw new PartError('application', 'Write the design and starter first.');
    await verifyStarter(
      { profile: source.design.profile, ...source.application },
      scope.ownerId,
      signal,
    );
  } else {
    await verifyProject(compileSource(source), scope.ownerId, signal, check);
  }
  signal?.throwIfAborted();
  if (check === 'all') await markVerified(scope, revision);
  else requireRevision(await readDraft(scope), revision);
}

/** Staging an installation never edits the course. Its transaction must still bind this
 * exact verified revision alongside the scene or roll back the whole document write. */
export async function publishProject(scope: DraftScope, revision: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const draft = await readDraft(scope);
  if (!revision || draft.revision !== revision || !draft.verified)
    throw new CodingProjectError(
      'Run all checks on the current project revision before publishing.',
    );
  await requireRuntime(scope.ownerId);
  const { bundle } = compileSource(draft.source);
  signal?.throwIfAborted();
  const ref = await installGeneratedProjectPackage(scope.ownerId, bundle).catch(() => {
    signal?.throwIfAborted();
    throw new CodingProjectError(
      'Project verification passed but installation failed. Check available storage and retry this page.',
      'PROJECT_UNAVAILABLE',
    );
  });
  signal?.throwIfAborted();
  return ref;
}

/** Workbench boundary. Never serialize a raw draft, validator payload, or provider error. */
export async function projectOperation(
  scope: DraftScope,
  op: ProjectOperation,
  aiCall: AICallFn,
  context: ProjectContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  try {
    signal?.throwIfAborted();
    const current = await readDraft(scope);
    if (op.action === 'read') return { ...status(current), ...inspect(current.source, op) };
    requireRevision(current, op.revision);
    if (op.action === 'file') {
      const app = current.source.application;
      if (
        !app ||
        !file.safeParse(op.path).success ||
        !Object.hasOwn(app.starter, op.path) ||
        !fileText.safeParse(op.text).success
      )
        throw new PartError('application', 'Choose a starter file and supply its complete source.');
      const starter = { ...app.starter, [op.path]: op.text };
      signal?.throwIfAborted();
      return status(
        await saveDraft(scope, op.revision, {
          ...current.source,
          application: { ...app, starter },
        }),
      );
    }
    if (op.action === 'write') {
      if (op.part === 'design') await requireRuntime(scope.ownerId);
      return status(
        await writePart(scope, current, op.part, op.instruction, aiCall, context, signal),
      );
    }
    await requireRuntime(scope.ownerId);
    await checkRevision(scope, current, op.scope, signal);
    return {
      ...status(current),
      verified: current.verified || op.scope === 'all',
      passed: op.scope,
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DraftConflict)
      return {
        error: 'project-conflict',
        message:
          'Read the current draft and check the target page. Only projects with author source can be edited.',
      };
    if (error instanceof PartError || error instanceof InvalidCandidate)
      return { error: 'project-invalid', part: error.part, message: error.message };
    if (error instanceof ProjectVerificationUnavailable)
      return { error: 'project-unavailable', message: error.message };
    if (error instanceof CodingProjectError) return { error: error.code, message: error.message };
    return {
      error: 'project-operation-failed',
      message: 'Read the latest saved draft before retrying.',
    };
  }
}
