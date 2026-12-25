import { stampNarrationOntoScene } from '@/lib/audio/stamp-narration';
import type { Scene } from '@/lib/types/stage';

import type { CourseStore } from './course-tools';
import { putSceneBringingCurrent } from './document-writes';
import { runStageMutation } from './mutation-fence';

/**
 * Persist TTS audio onto the page as it is now. Synthesis holds a snapshot;
 * a concurrent edit of that page's content or title must not be restored.
 */
export async function persistStampedNarration(
  store: CourseStore,
  stageId: string,
  synthesized: Scene,
  signal: AbortSignal | undefined,
): Promise<Scene> {
  return runStageMutation(signal, async () => {
    const latest = await store.loadDocument(stageId);
    // If the document is gone, or the scene was deleted while synthesis was
    // in flight, skip the write rather than resurrecting a deleted page.
    const live = latest?.scenes.find((item) => item.id === synthesized.id);
    if (!live) return synthesized;
    const merged = stampNarrationOntoScene(live, synthesized);
    await putSceneBringingCurrent(store, stageId, merged);
    return merged;
  });
}
