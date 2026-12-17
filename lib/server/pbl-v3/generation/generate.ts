import 'server-only';
import type { SceneContentOptions } from '@openmaic/generation';
import type { SceneOutline } from '@/lib/types/generation';
import { DraftConflict, readDraft, type DraftScope } from './draft-store';
import { CodingProjectError } from './error';
import { checkRevision, publishProject, requireRuntime, writePart } from './operations';
import { pageNeedsModel } from './intent';
import { authorPart } from './parts';
import { checkApplication, PartError, partOrder, type SourcePart } from './source';
import { InvalidCandidate, ProjectVerificationUnavailable } from './verify';

export interface ProjectContext {
  course?: string;
  request?: string;
  audience?: string;
  materials?: string;
  pages?: string[];
  multipleProducts?: boolean;
  language?: string;
  page?: Pick<SceneOutline, 'order' | 'title' | 'description' | 'keyPoints' | 'pblConfig'>;
}

function pageContext(
  context: ProjectContext,
  language: string | undefined,
  outline: ProjectContext['page'],
) {
  if (!outline) return { ...context, language };
  const { order, title, description, keyPoints, pblConfig } = outline;
  return { ...context, language, page: { order, title, description, keyPoints, pblConfig } };
}

type Generator = NonNullable<SceneContentOptions['generateCodingProject']>;

/** Classic courses have no conversational author. Drive the same narrow writes,
 * durable revisions and checks as the workbench. The run checkpoint only carries
 * the revision and installed reference, never the private source. */
export function codingProjectGenerator(
  scope: DraftScope,
  context: ProjectContext,
  signal: AbortSignal | undefined,
  onVerified: (revision: number) => void,
): Generator {
  return async (outline, aiCall) => {
    signal?.throwIfAborted();
    const config = outline.pblConfig;
    if (
      config?.scenarioRoleplay ||
      config?.projectMode === 'practice' ||
      config?.recommendedMode !== 'coding'
    )
      return null;
    await requireRuntime(scope.ownerId);
    const request = pageContext(context, context.language, outline);
    try {
      let draft = await readDraft(scope);
      const needsModel = pageNeedsModel(
        request.request ?? '',
        request.page,
        request.multipleProducts,
      );
      if (needsModel && draft.source.design && !draft.source.design.model)
        throw new CodingProjectError(
          'This saved project was designed without in-app AI. Generate a new project to include the model action.',
          'PROJECT_UNSUPPORTED',
        );
      let repair: PartError | InvalidCandidate | undefined;
      const complete = async (part: SourcePart, instruction: string) => {
        const value = await authorPart(draft.source, part, instruction, request, aiCall, signal);
        draft = await writePart(scope, draft, part, value, signal);
      };
      // One targeted repair per attempt, including malformed model output.
      // A subsequent manual Retry continues from the last successful part.
      while (!draft.verified) {
        try {
          // A previously saved starter may predate the learner-file check.
          if (!repair && draft.source.application) checkApplication(draft.source);
          if (repair) {
            const { part, message } = repair;
            await complete(
              part === 'decision' || part === 'guidance' || part === 'quiz' ? 'lesson' : part,
              message,
            );
          }
          for (const part of partOrder) {
            if (!draft.source[part])
              await complete(part, 'Complete this part for the final project page.');
          }
          await checkRevision(scope, draft, 'all', signal);
          break;
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof PartError || error instanceof InvalidCandidate)) throw error;
          if (repair)
            throw new CodingProjectError(
              `The project did not pass verification (${error.part}). Retry this page or adjust its requirements.`,
            );
          repair = error;
        }
      }
      const ref = await publishProject(scope, draft.revision, signal, needsModel);
      onVerified(draft.revision);
      return ref;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ProjectVerificationUnavailable)
        throw new CodingProjectError(error.message, 'PROJECT_UNAVAILABLE');
      if (error instanceof DraftConflict)
        throw new CodingProjectError('The project page changed. Retry from the latest outline.');
      throw error;
    }
  };
}
