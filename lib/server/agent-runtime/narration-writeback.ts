import { stampNarrationOntoScene } from '@/lib/audio/stamp-narration';
import type { Scene } from '@/lib/types/stage';

import type { CourseStore } from './course-tools';
import { changeScene } from './document-writes';
import { runStageMutation } from './mutation-fence';

/**
 * Persist TTS audio onto the page as it is now. Synthesis holds a snapshot;
 * a concurrent edit of that page's content or title must not be undone, and a
 * page deleted meanwhile stays deleted.
 */
export async function persistStampedNarration(
  store: CourseStore,
  stageId: string,
  synthesized: Scene,
  signal: AbortSignal | undefined,
): Promise<Scene> {
  return runStageMutation(signal, async () => {
    const written = await changeScene(
      store,
      stageId,
      synthesized.id,
      (live) => live && stampNarrationOntoScene(live, synthesized),
    );
    return written ?? synthesized;
  });
}
