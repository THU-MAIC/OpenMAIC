'use client';

/**
 * The classroom of a course a generation run is producing.
 *
 * The run appends each scene to the course document as it is ready and
 * places each image and video as it is stored; the classroom follows the
 * run's events, reads the scenes it appended, and renders the run's state the
 * way classic generation rendered its own: the next scene's placeholder while
 * generating, the failed scene with Retry when the run paused, each media
 * element's skeleton, failure (with Retry) or disabled placeholder. Until the
 * run completes the course is read-only here: the server refuses every other
 * writer.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { hasLearnerSceneChange, setServerGeneratingStage, useStageStore } from '@/lib/store/stage';
import { courseSaver } from '@/lib/course-saving/savers';
import { useModelCapabilities } from '@/lib/model-settings/use-model-settings';
import { useClassroomHref } from '@/lib/workbench/shell-extensions';
import { fetchScenesByIds, fetchStageManifest } from '@/lib/workbench/stage-freshness';
import { createLogger } from '@/lib/logger';
import { getClientTranslation } from '@/lib/i18n';
import type { SceneOutline } from '@/lib/types/generation';

import { RunApiError, runErrorText } from './api';
import { retryPausedRun, retryRunMedia } from './commands';
import { applyRunMedia, registerRunMediaRetry, type RunMediaSlots } from './run-media';
import {
  courseFenced,
  courseGenerationComplete,
  mergeServerScenes,
  RunCourseSceneSync,
} from './run-course';
import { isFinishedRunState, type RunView } from './types';
import { useGenerationRun } from './use-generation-run';
import { runIdOfCourse } from './run-id';
import { courseRunHref, courseRunStatus, type CourseRunStatus } from './course-card';

const log = createLogger('RunCourse');

export { runIdOfCourse } from './run-id';

/** The scene index a step id names. */
function sceneIndexOfStep(step: string | null | undefined): number | null {
  const match = step ? /^scene:(\d+):/.exec(step) : null;
  return match ? Number(match[1]) : null;
}

/** The outlines a paused run failed at: the step it stopped at and the scenes it went on past. */
export function failedOutlinesOfRun(
  view: RunView,
  outlines: readonly SceneOutline[],
): SceneOutline[] {
  if (view.state !== 'paused') return [];
  const indices = new Set(Object.keys(view.skippedScenes).map(Number));
  const stopped = sceneIndexOfStep(view.error?.step);
  if (stopped !== null) indices.add(stopped);
  return [...indices]
    .sort((a, b) => a - b)
    .flatMap((index) => (outlines[index] ? [outlines[index]!] : []));
}

/** The outline of the scene a paused run stopped at; null when it stopped outside the scenes. */
export function pausedOutlineOfRun(
  view: RunView,
  outlines: readonly SceneOutline[],
): SceneOutline | null {
  if (view.state !== 'paused') return null;
  const stopped = sceneIndexOfStep(view.error?.step);
  return stopped === null ? null : (outlines[stopped] ?? null);
}

/** A paused run's failure, with the outline of the scene it stopped at (null outside the scenes). */
export type RunCourseFailure = NonNullable<RunView['error']> & { outlineId: string | null };

/** The classroom's generation status for a run state. */
export function generationStatusOfRun(
  state: RunView['state'],
): 'generating' | 'paused' | 'completed' | 'idle' {
  if (state === 'paused') return 'paused';
  if (state === 'completed') return 'completed';
  if (state === 'ended') return 'idle';
  return 'generating';
}

/** The scene of the store that holds a media element (by its placeholder). */
export function sceneHoldingElement(elementId: string): string | null {
  for (const scene of useStageStore.getState().scenes) {
    if (JSON.stringify(scene.content).includes(`"${elementId}"`)) return scene.id;
  }
  return null;
}

/**
 * Show the media states of a course's run, and read again the scenes in which
 * it placed an image or a video. `placed` holds the assets already seen.
 */
export function mirrorRunMedia(
  stageId: string,
  media: RunView['media'],
  slots: RunMediaSlots,
  placed: Record<string, string>,
  sync: RunCourseSceneSync | null,
): void {
  const changed: string[] = [];
  for (const [elementId, state] of Object.entries(media)) {
    if (state.status === 'done' && placed[elementId] !== state.assetId) {
      placed[elementId] = state.assetId ?? '';
      const sceneId = sceneHoldingElement(elementId);
      if (sceneId) changed.push(sceneId);
    }
  }
  applyRunMedia(stageId, media, slots);
  if (changed.length > 0 && sync) {
    sync.markChanged(changed);
    void sync.sync();
  }
}

export function useRunCourse(input: { classroomId: string; ready: boolean }): {
  /** The run producing this course, while the classroom follows it. */
  runId: string | null;
  /**
   * While the run is not over (the course is read-only until it is): its
   * state, and where its progress is followed (the standalone classroom, or
   * the run's preview while its outline waits). Null otherwise.
   */
  generation: { status: CourseRunStatus; href: string } | null;
  /** The paused run's failure, or that the sign-in has ended; cleared while the run proceeds. */
  failure: RunCourseFailure | null;
  /** Retry the failed scene of a paused run, or following the run after a sign-in. */
  retryOutline: (outlineId: string) => Promise<void>;
} {
  const producer = useStageStore((s) => s.outlineProducer);
  const producerRef = useStageStore((s) => s.outlineProducerRef);
  const storeOutlines = useStageStore((s) => s.outlines);
  const loadedId = useStageStore((s) => s.stage?.id ?? null);
  const runId =
    input.ready && loadedId === input.classroomId ? runIdOfCourse(producer, producerRef) : null;
  const { view, status, refusalCode, refresh } = useGenerationRun(runId, { notified: true });
  // The page cannot follow the run until they sign in again: the next scene's
  // card says so, in place of generating on.
  const signedOut = status === 'signed-out';
  const nextOutlineId = useStageStore((s) => s.generatingOutlines[0]?.id ?? null);
  const capabilities = useModelCapabilities();
  const viewRef = useRef<RunView | null>(null);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const reconciliationKey = runId ? `${input.classroomId}:${runId}` : null;

  // The scene reads, for this course while it follows a run.
  const [syncEntry, setSyncEntry] = useState<{
    key: string;
    sync: RunCourseSceneSync;
  } | null>(null);
  const sync = syncEntry?.key === reconciliationKey ? syncEntry.sync : null;
  useEffect(() => {
    if (!runId || !reconciliationKey) return;
    const stageId = input.classroomId;
    const created = new RunCourseSceneSync(stageId, {
      fetchManifest: fetchStageManifest,
      fetchScenes: fetchScenesByIds,
      knownSceneIds: () => useStageStore.getState().scenes.map((scene) => scene.id),
      apply: (scenes) => {
        const state = useStageStore.getState();
        if (state.stage?.id !== stageId) return;
        // A PBL scene the classroom holds carries the learner's progress
        // (the run never changes it after appending it): it is kept.
        const pblScenes = new Set(
          state.scenes.filter((scene) => scene.content.type === 'pbl').map((scene) => scene.id),
        );
        const patch = mergeServerScenes(
          state,
          scenes,
          stageId,
          (sceneId) => pblScenes.has(sceneId) || hasLearnerSceneChange(stageId, sceneId),
        );
        if (patch) useStageStore.setState(patch);
        // What later edits of these scenes are compared with.
        for (const scene of scenes) courseSaver(stageId)?.recordServerPage(scene);
      },
      onWarn: (message, error) => log.warn(`${message}:`, error),
    });
    setSyncEntry({ key: reconciliationKey, sync: created });
    return () => {
      created.close();
      setSyncEntry((current) => (current?.sync === created ? null : current));
    };
  }, [runId, input.classroomId, reconciliationKey]);

  // The course is read-only while its run is not over, or not known to be; a
  // finished run lifts it once the classroom holds the run's last writes. The
  // document was loaded before the run was read, so even a run that was over
  // when the classroom opened is read once more first.
  const [reconciledKey, setReconciledKey] = useState<string | null>(null);
  const reconciled = reconciliationKey !== null && reconciledKey === reconciliationKey;
  const finished = !!view && isFinishedRunState(view.state);
  useEffect(() => {
    if (!finished || reconciled || !sync || !reconciliationKey) return;
    let cancelled = false;
    const onStalled = () => {
      if (cancelled) return;
      const state = useStageStore.getState();
      if (state.stage?.id === input.classroomId && state.generatingOutlines.length > 0) {
        useStageStore.setState({ generationInterrupted: true });
      }
    };
    void sync.reconcile(onStalled).then(() => {
      if (!cancelled) setReconciledKey(reconciliationKey);
    });
    return () => {
      cancelled = true;
    };
  }, [finished, reconciled, sync, reconciliationKey, input.classroomId]);

  const fenced = courseFenced({ runId, status, view, reconciled });
  useEffect(() => {
    if (!runId) return;
    setServerGeneratingStage(fenced ? input.classroomId : null);
    useStageStore.setState({ courseGenerating: fenced });
    return () => {
      setServerGeneratingStage(null);
      useStageStore.setState({ courseGenerating: false });
    };
  }, [runId, fenced, input.classroomId]);

  // A run that is unknown (its log was compacted after it finished) leaves the course as loaded;
  // outlines it left pending will never be produced, so they show as interrupted.
  useEffect(() => {
    if (status !== 'missing' || !runId) return;
    log.info(`Run ${runId} of this course is no longer kept`);
    const state = useStageStore.getState();
    if (state.stage?.id === input.classroomId && state.generatingOutlines.length > 0) {
      useStageStore.setState({ generationInterrupted: true });
    }
  }, [status, runId, input.classroomId]);

  // Scenes appended since this classroom read the course.
  const scenesCompleted = view?.progress.scenesCompleted ?? 0;
  const scenesReported = view ? Object.keys(view.readyScenes).length : 0;
  useEffect(() => {
    // Reconciliation already covers progress delivered with the final event.
    if (sync && view && !finished) void sync.sync();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on progress, not every event
  }, [sync, !!view, scenesCompleted, scenesReported, finished]);

  // Media: the run's states in the media store; a placed image or video
  // rewrote its scene, which is read again.
  const slots = { image: !!capabilities.image, video: !!capabilities.video };
  const lastMedia = useRef<Record<string, string>>({});
  useEffect(() => {
    if (!view) return;
    mirrorRunMedia(input.classroomId, view.media, slots, lastMedia.current, sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- slots is derived each render
  }, [view?.media, input.classroomId, sync, slots.image, slots.video]);

  // The run's state as the classroom's generation state.
  useEffect(() => {
    if (!view) return;
    const store = useStageStore.getState();
    const outlines = view.outline?.outlines ?? store.outlines;
    // Keep the placeholder selectable until the last read can replace it.
    // Clearing it sooner makes playback return to the previous page.
    const completed = courseGenerationComplete({ view, reconciled });
    useStageStore.setState({
      generationStatus: completed
        ? 'completed'
        : view.state === 'completed'
          ? 'generating'
          : generationStatusOfRun(view.state),
      failedOutlines: signedOut
        ? store.generatingOutlines.slice(0, 1)
        : failedOutlinesOfRun(view, outlines),
      ...(completed
        ? { generationComplete: true, generatingOutlines: [], generationInterrupted: false }
        : {}),
    });
  }, [view?.state, view?.error, view?.skippedScenes, view?.outline, signedOut, reconciled]); // eslint-disable-line react-hooks/exhaustive-deps

  // Media Retry is the run's command while this classroom follows the run.
  useEffect(() => {
    if (!runId) return;
    return registerRunMediaRetry(input.classroomId, async (elementId) => {
      const current = viewRef.current;
      if (!current) throw new Error('The generation run is not loaded');
      try {
        await retryRunMedia(current, elementId);
      } catch (error) {
        toast.error(runErrorText(error, getClientTranslation, 'generation.mediaGenerationFailed'));
        throw error;
      }
      // Follow the run again for the retried item.
      await refresh();
    });
  }, [runId, input.classroomId, refresh]);

  const retryOutline = useCallback(
    async (outlineId: string) => {
      if (signedOut) {
        await refresh();
        return;
      }
      const current = viewRef.current;
      if (!current || current.state !== 'paused') return;
      const outlines = current.outline?.outlines ?? useStageStore.getState().outlines;
      if (!failedOutlinesOfRun(current, outlines).some((outline) => outline.id === outlineId)) {
        return;
      }
      try {
        await retryPausedRun(current);
        // Queued until the run picks it up (after a media item in flight).
        useStageStore.setState({ failedOutlines: [], generationStatus: 'generating' });
      } catch (error) {
        log.warn('Retrying the run failed:', error);
        if (error instanceof RunApiError && error.errorCode === 'RUN_STATE_CONFLICT') {
          toast.info(getClientTranslation('generation.runChangedElsewhere'));
        } else {
          // Such as ACTIVE_RUN_LIMIT: a paused run does not count against the
          // limit; its Retry does.
          toast.error(runErrorText(error, getClientTranslation, 'generation.sceneGenerateFailed'));
        }
      }
      await refresh();
    },
    [refresh, signedOut],
  );

  const classroomHref = useClassroomHref();
  const runStatus = view && !finished ? courseRunStatus(view) : null;
  const pausedOutline = view
    ? pausedOutlineOfRun(view, view.outline?.outlines ?? storeOutlines)
    : null;
  return {
    runId: view ? runId : null,
    failure: signedOut
      ? { step: null, message: '', errorCode: refusalCode, outlineId: nextOutlineId }
      : view?.state === 'paused' && view.error
        ? { ...view.error, outlineId: pausedOutline?.id ?? null }
        : null,
    generation:
      view && runStatus
        ? {
            status: runStatus,
            href: courseRunHref(
              { id: view.runId, state: view.state, stageId: input.classroomId },
              classroomHref,
            ),
          }
        : null,
    retryOutline,
  };
}
