'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { collectCourseIssues, type CourseIssue } from '@openmaic/dsl';
import { observeLegacyCourseAudio } from '@/lib/device-storage/observe-legacy-speech-audio';
import { useStageStore } from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';
import { useModelCapabilities } from '@/lib/model-settings/use-model-settings';
import { serverTTSAvailable } from '@/lib/audio/tts-selection';

/**
 * Identity of the narration inputs the device-local audio evidence was checked
 * against: reuse evidence across unrelated edits, never across different
 * narration inputs.
 */
function legacySpeechEvidenceKey(scene: Pick<Scene, 'stageId' | 'id' | 'order' | 'actions'>) {
  return JSON.stringify([
    scene.stageId,
    scene.id,
    scene.order,
    (scene.actions ?? [])
      .filter((action) => action.type === 'speech')
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, text, audioId, audioInvalidated }) => [id, text, audioId, audioInvalidated]),
  ]);
}

/**
 * Every issue in the current course, derived by `collectCourseIssues` over the
 * live document plus this browser's context, so an issue disappears the moment
 * its cause is fixed.
 *
 * Narration issues wait on this device's audio cache. The list checks the
 * whole course against one key, so after a narration edit on any page every
 * page's narration issues are held back until the cache answers again (a
 * moment).
 */
export function useCourseIssues(): CourseIssue[] {
  const scenes = useStageStore((s) => s.scenes);
  const narrationEnabled = serverTTSAvailable(useModelCapabilities());
  const legacyKey = scenes.map((scene) => legacySpeechEvidenceKey(scene)).join('\n');
  const [legacy, setLegacy] = useState<{ key: string; audio: Map<string, Set<string>> } | null>(
    null,
  );
  // The cache query reads only what `legacyKey` identifies (each scene's id,
  // order, course and narration actions), so an unrelated edit keeps the
  // subscription instead of querying the whole course again.
  const scenesRef = useRef(scenes);
  useEffect(() => {
    scenesRef.current = scenes;
  }, [scenes]);
  useEffect(() => {
    return observeLegacyCourseAudio(
      scenesRef.current,
      // A failed lookup must not leave the list's narration issues pending.
      (audio) => setLegacy({ key: legacyKey, audio }),
      () => setLegacy({ key: legacyKey, audio: new Map() }),
    );
  }, [legacyKey]);
  return useMemo(
    () =>
      collectCourseIssues(
        { scenes },
        {
          narrationEnabled,
          hasLegacyAudio: (scene, action) =>
            legacy?.key === legacyKey
              ? (legacy.audio.get(scene.id)?.has(action.id) ?? false)
              : undefined,
        },
      ),
    [scenes, narrationEnabled, legacy, legacyKey],
  );
}
