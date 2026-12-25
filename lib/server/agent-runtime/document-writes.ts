import type { Stage } from '@openmaic/dsl';
import {
  DocumentVersionError,
  type DocumentStore,
  type MaicDocument,
  type SceneLike,
} from '@openmaic/storage';

/**
 * Incremental scene writes land only in already-current documents (see the
 * `DocumentVersionError` guard in `putScene`): a stale stored stamp means the
 * document's other scenes have not been lifted yet, and marking the whole
 * document current off one scene write would strand them below the
 * migrate-on-read line. A server tool hits that guard on its first write into
 * a course stored at an older DSL version, because the aggregate read
 * migrates in memory only — the stored stamp is still old.
 *
 * This wrapper is the server-side counterpart of the app autosave's
 * catch-and-full-save: on `not-current`, reload the (already migrated)
 * aggregate, splice the written scene in, and save the whole document, so the
 * current stamp is earned by an actually-run migration instead of being
 * asserted off one scene. Any other failure mode is rethrown untouched, and a
 * document that vanished between the failed write and the reload rethrows the
 * original error — nothing exists to bring current.
 *
 * Callers with a transaction-pinned store keep the fallback inside that
 * transaction and can apply the owner's full-document sanitizer on save.
 * For ordinary stores (reviewed in #1261), the fallback's reload → splice →
 * save spans two transactions, so a writer committing another scene inside
 * that window would be pruned by the snapshot save. Cross-session server
 * writers are excluded by the per-stage lease; the remaining competitor is
 * the browser autosave, which already replaces the whole document
 * last-writer-wins (the system's pre-existing document-level concurrency
 * model), and its data is periodic — the editor re-saves its live state on
 * the next tick. The window is one-shot per document: once the stamp is
 * current, every later write takes the `putScene` fast path.
 */
export async function putSceneBringingCurrent<TScene extends SceneLike, TStage extends Stage>(
  store: DocumentStore<TScene, TStage>,
  stageId: string,
  scene: TScene,
  prepareSnapshot?: (doc: MaicDocument<TScene, TStage>) => MaicDocument<TScene, TStage>,
): Promise<void> {
  try {
    await store.putScene(stageId, scene);
    return;
  } catch (error) {
    if (!(error instanceof DocumentVersionError) || error.kind !== 'not-current') throw error;
    const doc = await store.loadDocument(stageId);
    if (!doc) throw error;
    const scenes = doc.scenes.filter((item) => item.id !== scene.id);
    scenes.push(scene);
    scenes.sort((a, b) => a.order - b.order);
    const snapshot = { ...doc, scenes };
    await store.saveDocument(prepareSnapshot ? prepareSnapshot(snapshot) : snapshot);
  }
}
