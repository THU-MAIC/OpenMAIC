import { isDeepStrictEqual } from 'node:util';

import type { Stage } from '@openmaic/dsl';
import {
  DocumentVersionError,
  type DocumentStore,
  type MaicDocument,
  type SceneLike,
} from '@openmaic/storage';

import type {
  CourseChangeStore,
  CreateOnlyDocumentStore,
} from '@/lib/persistence/owner-bound-document-store';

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
 * For ordinary stores the fallback's reload → splice → save spans two
 * transactions; {@link changeScene} is the write that loses nothing.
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

/**
 * Change one page as it is stored now: a tool works on a copy for seconds or
 * minutes, and what the user saved meanwhile must not be put back. The
 * owner-bound store reads and writes as one step (`mutateScene`); other stores
 * have one writer. `change` gets null for a page that is gone and answers null
 * to write nothing. Answers the page written.
 */
export async function changeScene<TScene extends SceneLike, TStage extends Stage>(
  store: DocumentStore<TScene, TStage> &
    Partial<Pick<CreateOnlyDocumentStore<TScene, TStage>, 'mutateScene'>>,
  stageId: string,
  sceneId: string,
  change: (latest: TScene | null) => TScene | null,
): Promise<TScene | null> {
  if (!store.mutateScene) {
    const latest = await store.loadDocument(stageId);
    const next = change(latest?.scenes.find(({ id }) => id === sceneId) ?? null);
    if (next) await putSceneBringingCurrent(store, stageId, next);
    return next;
  }
  let written: TScene | null = null;
  await store.mutateScene(stageId, sceneId, (latest) => (written = change(latest)), undefined, {
    bringCurrent: true,
  });
  return written;
}

/** Whether a page still holds what it held, wherever it stands in the course now. */
export function sameContent(left: SceneLike, right: SceneLike): boolean {
  const content = (scene: SceneLike) => ({ ...scene, order: 0, createdAt: 0, updatedAt: 0 });
  return isDeepStrictEqual(content(left), content(right));
}

/** {@link changeScene} for a change of the whole course. Null when there is no such course. */
export async function changeDocument<TScene extends SceneLike, TStage extends Stage>(
  store: DocumentStore<TScene, TStage> & Partial<CourseChangeStore<TScene, TStage>>,
  stageId: string,
  change: (latest: MaicDocument<TScene, TStage>) => MaicDocument<TScene, TStage> | null,
): Promise<MaicDocument<TScene, TStage> | null> {
  if (store.changeDocument) return store.changeDocument(stageId, change);
  const latest = await store.loadDocument(stageId);
  const next = latest && change(latest);
  if (next) await store.saveDocument(next);
  return next;
}
