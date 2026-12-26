import type { LegacySpeechAction } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';

/** Whether a course is made: every page is there, and all its media is done or has failed. */
export function isExportReady(
  course: {
    scenes: readonly unknown[];
    generatingOutlines: readonly unknown[];
    failedOutlines: readonly unknown[];
  },
  mediaTasks: Record<string, { status: string }>,
): boolean {
  return (
    course.scenes.length > 0 &&
    course.generatingOutlines.length === 0 &&
    course.failedOutlines.length === 0 &&
    Object.values(mediaTasks).every(({ status }) => status === 'done' || status === 'failed')
  );
}

/** Whether an offline page with narration and videos has more in it than one without. */
export function hasPlaybackMedia(scenes: readonly Scene[]): boolean {
  return scenes.some(
    ({ actions, content }) =>
      (actions ?? []).some(
        (action) =>
          action.type === 'speech' &&
          Boolean(action.audioId || (action as LegacySpeechAction).audioUrl),
      ) ||
      (content.type === 'slide' &&
        (content.canvas?.elements ?? []).some(({ type }) => type === 'video')),
  );
}
