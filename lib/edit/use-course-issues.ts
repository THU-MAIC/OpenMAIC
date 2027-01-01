'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CourseIssue } from '@openmaic/dsl';
import { observeLegacyCourseAudio } from '@/lib/device-storage/observe-legacy-speech-audio';
import { fetchCourseIssues } from '@/lib/edit/fetch-course-issues';
import { useStageStore } from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';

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

/** Something learned for one course: it says nothing about another. */
type Read<T> = { courseId: string; value: T };

const NO_ISSUES: CourseIssue[] = [];

/** What the editor knows about a course's issues. */
export interface CourseIssues {
  /**
   * Every issue of the saved course the server lists, minus narration this
   * device still plays. Narration the device has not answered for yet keeps
   * its `local-audio-unchecked` evidence, and the list leaves it out meanwhile.
   */
  issues: CourseIssue[];
  /** The issues could not be read, and none are known for this course. */
  unavailable: boolean;
}

/**
 * The issues of the saved course as the server derives it — the derivation
 * the agent's `list_course_issues` runs too (RFC #1899). Read when the course
 * opens and again whenever a save of the course settles or the freshness sync
 * takes a change written elsewhere (the agent, another tab), so an entry
 * disappears once its fix is saved.
 *
 * Narration the server cannot vouch for is decided on this device: the server
 * lists it marked `local-audio-unchecked`, because its audio may still be
 * here. Those entries stay out until the device cache has answered, and for
 * good when it holds the audio. The list checks the whole course against one
 * key, so after a narration edit on any page every page's narration issues
 * wait again until the cache answers (a moment).
 *
 * `enabled: false` reads nothing and lists nothing, for a header that offers
 * the list only while the course is edited.
 */
export function useCourseIssues(enabled = true): CourseIssues {
  const courseId = useStageStore((s) => s.stage?.id ?? null);
  const scenes = useStageStore((s) => s.scenes);
  // Moves whenever a save of the course finishes, so the saved document can be read.
  const syncRequest = useStageStore((s) => s.stageSyncRequest);
  // Moves whenever the freshness sync takes scenes the server holds into the
  // store: a change written elsewhere, which no save of this browser announces.
  const applied = useStageStore((s) => s.stageSyncApplied);

  const [read, setRead] = useState<Read<CourseIssue[]> | null>(null);
  const [failed, setFailed] = useState<Read<null> | null>(null);

  useEffect(() => {
    if (!courseId || !enabled) return;
    const controller = new AbortController();
    const signal = controller.signal;
    // An earlier read is aborted by the next trigger; only its own failure counts.
    fetchCourseIssues(courseId, signal).then(
      (issues) => {
        if (!signal.aborted) setRead({ courseId, value: issues });
      },
      () => {
        // The last list stays; the next save or sync reads again.
        if (!signal.aborted) setFailed({ courseId, value: null });
      },
    );
    return () => controller.abort();
  }, [courseId, enabled, syncRequest, applied]);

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
    if (!enabled) return;
    return observeLegacyCourseAudio(
      scenesRef.current,
      // A failed lookup must not leave the list's narration issues pending.
      (audio) => setLegacy({ key: legacyKey, audio }),
      () => setLegacy({ key: legacyKey, audio: new Map() }),
    );
  }, [legacyKey, enabled]);
  // The device has answered for the narration inputs now in the document.
  const answered = legacy?.key === legacyKey;

  const listed = enabled && read?.courseId === courseId ? read.value : NO_ISSUES;
  const issues = useMemo(
    () =>
      listed.flatMap((issue) => {
        if (issue.evidence !== 'local-audio-unchecked') return [issue];
        // Not answered yet: it keeps its mark, and the list leaves it out.
        if (!answered) return [issue];
        // Answered: this device still plays the narration, so all is well here.
        if (legacy?.audio.get(issue.sceneId)?.has(issue.actionId ?? '')) return [];
        const { evidence: _unchecked, ...checked } = issue;
        return [checked];
      }),
    [listed, answered, legacy],
  );

  return {
    issues,
    unavailable: enabled && failed?.courseId === courseId && read?.courseId !== courseId,
  };
}
