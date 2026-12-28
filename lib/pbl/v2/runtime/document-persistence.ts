import type { Scene } from '@/lib/types/stage';
import { resolvePBLContent } from '@/lib/pbl/legacy/read';
import { synchronizePBLProjectRuntime } from './hydration';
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
  runtime?: Pick<Parameters<typeof synchronizePBLProjectRuntime>[0], 'store' | 'learnerKey'>,
): Promise<Scene[]> {
  // Browser autosave has no progress to commit. Only the one-way importer
  // transfers learner work to its separate, explicitly supplied store.
  if (!runtime?.store) return [...scenes];
  await Promise.all(
    scenes.map(async (scene) => {
      const content = scene.content;
      if (content.type !== 'pbl') return;
      const resolved = resolvePBLContent(content);
      if (resolved.kind !== 'v2') return;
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
