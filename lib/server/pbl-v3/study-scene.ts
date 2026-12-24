import 'server-only';

import { isPBLV3Reference } from '@/lib/pbl/v3/types';
import { SandboxError } from '@/lib/sandbox/errors';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { resolveProject } from './project-resolver';
import { LearningStore } from './store';
import { readableProjectAuthor } from './study-access';

/** A missing or inaccessible course has no study for the legacy activity check. */
export async function findStudyScene(principal: OwnerPrincipal, stageId: string, sceneId: string) {
  const store = await LearningStore.open(principal);
  const authorId = await readableProjectAuthor(store.pool, principal, stageId);
  return authorId ? studyScene(store, principal, stageId, sceneId, authorId) : null;
}

/** The published project belongs to the course author, the study to the current learner. */
export function studyScene(
  store: LearningStore,
  principal: OwnerPrincipal,
  stageId: string,
  sceneId: string,
  authorId: string,
) {
  // Authorize before checking a command key. A replay need not load either project.
  const findStudy = () => store.findForScene(principal.ownerId, stageId, sceneId, authorId);
  const loadProject = async () => {
    const documents = await getOwnerScopedDocumentStore(principal);
    const scene = await documents.getScene(stageId, sceneId);
    const content = scene?.content as { type?: string; projectV3?: unknown } | undefined;
    if (content?.type !== 'pbl' || !isPBLV3Reference(content.projectV3))
      throw new SandboxError(
        'PBL_NOT_FOUND',
        404,
        'The classroom does not contain this learning project.',
      );
    return resolveProject(authorId, stageId, content.projectV3, undefined, sceneId);
  };
  return { store, principal, stageId, sceneId, authorId, findStudy, loadProject };
}

export type StudyScene = ReturnType<typeof studyScene>;
