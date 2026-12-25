import type { Scene } from '@/lib/types/stage';
import { resolvePBLContent } from '@/lib/pbl/legacy/read';
import { isGuidedCourseManaged, legacyCourseToken } from './managed-course';
import { documentContainsLearnerState, synchronizePBLProjectRuntime } from './hydration';
import { pblSceneAsPersisted } from './persisted-scene';

/**
 * Strip scenes with an authoritative projectV2 to their design templates before
 * document persistence. Authority is decided by `resolvePBLContent`, the same
 * rule the renderer uses: a payload the classroom will not show as v2 (damaged
 * or not runnable) is inert bytes here too and round-trips untouched, as does
 * any legacy projectConfig on the same scene — the original v1 record,
 * including its chat history, is never rewritten or lost.
 */
export async function preparePBLScenesForDocumentPersistence(
  stageId: string,
  scenes: readonly Scene[],
  /** A runtime store and learner key other than the app's (the one-way importer's). */
  runtime: Pick<Parameters<typeof synchronizePBLProjectRuntime>[0], 'store' | 'learnerKey'> = {},
): Promise<Scene[]> {
  // Until open has resolved ownership, keep legacy embedded progress intact.
  // The one-way importer supplies a separate store and must finish its own handoff.
  if (!runtime.store && !legacyCourseToken(stageId)) {
    return isGuidedCourseManaged(stageId) ? scenes.map(pblSceneAsPersisted) : [...scenes];
  }
  await Promise.all(
    scenes.map(async (scene) => {
      const content = scene.content;
      if (content.type !== 'pbl') return;
      const resolved = resolvePBLContent(content);
      if (resolved.kind !== 'v2') return;
      // An unrelated page can be saved before its project has been opened.
      // Never turn its blank design into a replacement for real progress.
      if (!runtime.store && !documentContainsLearnerState(resolved.projectV2)) return;
      await synchronizePBLProjectRuntime({
        stageId,
        sceneId: scene.id,
        project: resolved.projectV2,
        ...runtime,
      });
    }),
  );

  return scenes.map(pblSceneAsPersisted);
}
