import 'server-only';
import { projectModelEnabled } from './intent';
import { installGeneratedProjectPackage } from '../project-resolver';
import { applicationFiles, file, source as fileText } from './author';
import {
  DraftConflict,
  markVerified,
  readDraft,
  saveDraft,
  type DraftRecord,
  type DraftScope,
} from './draft-store';
import { CodingProjectError } from './error';
import {
  checkPatches,
  compileSource,
  PartError,
  partOrder,
  putPart,
  type ProjectPart,
  type ProjectSource,
} from './source';
import {
  InvalidCandidate,
  ProjectVerificationUnavailable,
  runnableProjectsAvailable,
  verifyProject,
  verifyStarter,
  type ProjectPreviewImage,
} from './verify';

type Check = 'build' | 'tests' | 'preview' | 'all';
export type ProjectOperation =
  | { action: 'read'; part?: ProjectPart; path?: string; includePrivate?: boolean }
  | { action: 'write'; revision: number; part: ProjectPart; value: unknown }
  | { action: 'file'; revision: number; path: string; text: string }
  | { action: 'check'; revision: number; scope: Check; screenshots?: boolean };

function requireRevision(record: DraftRecord, revision: number) {
  if (record.revision !== revision) throw new DraftConflict();
}

export async function requireRuntime(ownerId: string) {
  if (!(await runnableProjectsAvailable({ ownerId })))
    throw new CodingProjectError(
      'Coding projects require an agent with tool calling, a configured sandbox, preview and checkpoints. Check the configuration and retry.',
      'PROJECT_UNAVAILABLE',
    );
}

/** Keep routine author reads small. Full private parts are opt-in. */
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
  const unit = lesson?.milestones[0];
  const quiz = unit?.quiz.map(({ q, options }) => ({ q, options }));
  switch (part) {
    case 'design':
      return {
        part,
        value: design && {
          ...design,
          behaviors: design.behaviors.map(({ cases, ...b }) => ({ ...b, caseCount: cases.length })),
        },
      };
    case 'lesson':
      return { part, value: lesson && { ...lesson, milestones: [{ ...unit, quiz }] } };
    case 'decision':
      return { part, value: unit?.decisions[0] };
    case 'guidance':
      return { part, value: unit?.guidance };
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
          referenceCount: assessment.checks[0]!.references.length,
          learnerPaths: Object.keys(assessment.checks[0]!.references[0]!.files),
        },
      };
    case 'preview':
      return {
        part,
        value: preview && {
          method: preview.checks[0]!.method,
          actionCount: preview.checks[0]!.actions.length,
        },
      };
  }
}

function status({ source, revision, verified }: DraftRecord) {
  return { revision, verified, missing: partOrder.filter((part) => !source[part]) };
}

function requireProjectModel(source: ProjectSource) {
  if (source.design?.model && !projectModelEnabled())
    throw new CodingProjectError(
      'This host does not provide a project model. Enable the project model and retry.',
      'PROJECT_UNAVAILABLE',
    );
}

export async function writePart(
  scope: DraftScope,
  current: DraftRecord,
  part: ProjectPart,
  value: unknown,
  signal?: AbortSignal,
) {
  const next = putPart(current.source, part, value);
  // A replacement application can change the API and selectors. In a
  // Classic run regenerate its demo, preserving the assessment and cases.
  if (scope.runId && part === 'application' && current.source.application) {
    if (next.assessment) checkPatches(next, 'application');
    delete next.preview;
  }
  requireProjectModel(next);
  signal?.throwIfAborted();
  return saveDraft(scope, current.revision, next);
}

export async function checkRevision(
  scope: DraftScope,
  current: DraftRecord,
  check: Check,
  signal?: AbortSignal,
  screenshots = false,
) {
  let images: ProjectPreviewImage[] | undefined;
  const { source, revision } = current;
  signal?.throwIfAborted();
  try {
    if (check === 'build') {
      if (!source.design || !source.application)
        throw new PartError('application', 'Write the design and starter first.');
      await verifyStarter(
        {
          profile: source.design.profile,
          ...source.application,
          starter: applicationFiles(source.design, source.application.starter),
        },
        scope.ownerId,
        signal,
      );
    } else {
      images = await verifyProject(
        compileSource(source),
        scope.ownerId,
        signal,
        check,
        screenshots,
      );
    }
  } catch (error) {
    signal?.throwIfAborted();
    // A concurrent check may have verified this revision since our read.
    // The store compares the revision before changing its verdict.
    if (error instanceof InvalidCandidate) await markVerified(scope, revision, false);
    throw error;
  }
  signal?.throwIfAborted();
  if (check === 'all') await markVerified(scope, revision);
  else requireRevision(await readDraft(scope), revision);
  return images;
}

/** Staging an installation never edits the course. Its transaction must still bind this
 * exact verified revision alongside the scene or roll back the whole document write. */
export async function publishProject(
  scope: DraftScope,
  revision: number,
  signal?: AbortSignal,
  needsModel?: boolean,
) {
  signal?.throwIfAborted();
  const draft = await readDraft(scope);
  if (!revision || draft.revision !== revision || !draft.verified)
    throw new CodingProjectError(
      'Run all checks on the current project revision before publishing.',
    );
  await requireRuntime(scope.ownerId);
  if (needsModel === false && draft.source.design?.model)
    throw new CodingProjectError(
      'Remove the model action from this design and verify the offline revision before publishing.',
    );
  if (needsModel && !draft.source.design?.model)
    throw new CodingProjectError(
      'Enable model:true in the design for the requested AI action and verify this revision again.',
    );
  requireProjectModel(draft.source);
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
  signal?: AbortSignal,
  // Author-only observations use the normal tool result channel.
  sendToAuthor?: (content: ProjectPreviewImage | { type: 'text'; text: string }) => void,
): Promise<Record<string, unknown>> {
  try {
    signal?.throwIfAborted();
    const current = await readDraft(scope);
    if (op.action === 'read') {
      const details = inspect(current.source, op);
      if (op.includePrivate) {
        const part = op.part;
        const source = current.source;
        if (
          !part ||
          op.path ||
          part === 'decision' ||
          part === 'guidance' ||
          part === 'application'
        )
          throw new CodingProjectError(
            'Request one private part: design, lesson, quiz, assessment or preview.',
          );
        const value = part === 'quiz' ? source.lesson?.milestones[0]?.quiz : source[part];
        if (value)
          sendToAuthor?.({
            type: 'text',
            text:
              '\nPrivate author data. Keep it out of learner content and chat.\n' +
              JSON.stringify({ part, value }),
          });
      }
      return { ...status(current), ...details };
    }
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
      return status(await writePart(scope, current, op.part, op.value, signal));
    }
    await requireRuntime(scope.ownerId);
    const images = await checkRevision(scope, current, op.scope, signal, op.screenshots);
    for (const image of images ?? []) sendToAuthor?.(image);
    return {
      ...status(current),
      verified: current.verified || op.scope === 'all',
      passed: op.scope,
      ...(op.screenshots && { screenshotCount: images?.length ?? 0 }),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DraftConflict && error.reason === 'missing-source')
      return {
        error: 'project-source-unavailable',
        message:
          'This classroom has a runtime project but no editable author source. Keep the page intact. Do not retry or regenerate it.',
      };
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
