import { liveQuery } from 'dexie';
import { speechAudioId } from '@/lib/audio/regenerate-speech-tts';
import { rowBelongsToAction } from '@/lib/audio/adopt-cached-narration';
import { db } from '@/lib/device-storage/database';
import type { Scene } from '@/lib/types/stage';

/**
 * The course's narration audio cached on this device: one liveQuery covering
 * every scene, reporting per-scene evidence so a whole-course issue list pays
 * one table subscription instead of one per scene. Only device-cache evidence
 * is observed; course data remains in the document store.
 */
export function observeLegacyCourseAudio(
  scenes: readonly Pick<Scene, 'actions' | 'order' | 'stageId' | 'id'>[],
  next: (audio: Map<string, Set<string>>) => void,
  error: () => void,
): () => void {
  const subscription = liveQuery(async () => {
    const audio = new Map<string, Set<string>>();
    for (const scene of scenes) {
      const actionIds = new Set<string>();
      for (const action of scene.actions ?? []) {
        if (action.type !== 'speech' || action.audioId || action.audioInvalidated || !action.id)
          continue;
        const derivedRef = speechAudioId(scene.order, action.id);
        const row = await db.audioFiles.get(derivedRef);
        if (row && rowBelongsToAction(row, scene.stageId, { derivedRef, text: action.text })) {
          actionIds.add(action.id);
        }
      }
      audio.set(scene.id, actionIds);
    }
    return audio;
  }).subscribe({ next, error });
  return () => subscription.unsubscribe();
}
