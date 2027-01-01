/**
 * The commands the browser sends a run, each idempotent by its `commandId`.
 *
 * One user intent is one command: the id is derived from what the command
 * acts on (the outline revision, the failure the run is paused at, the media
 * failure), so a repeated click or a resend after a lost answer carries the
 * same id and the server answers what the first one did.
 */
import { newCommandId } from '@/lib/utils/command-id';
import { confirmRunOutline, holdRunOutline, retryRun, startMediaRun } from './api';
import type { RunView } from './types';
import type { SceneOutline } from '@/lib/types/generation';

const commandIds = new Map<string, string>();

/** The command id for one intent, minted once per key. */
export function commandIdFor(key: string, kind: string): string {
  let id = commandIds.get(key);
  if (!id) {
    id = newCommandId(kind);
    commandIds.set(key, id);
  }
  return id;
}

/** Test hook. */
export function resetCommandIds(): void {
  commandIds.clear();
}

/** Confirm the outline the run waits on, with the learner's edit when there is one. */
export function confirmOutline(
  view: Pick<RunView, 'runId' | 'outline'>,
  editedOutlines?: SceneOutline[],
): Promise<unknown> {
  if (!view.outline) throw new Error('The run has no outline to confirm');
  const revision = view.outline.revision;
  const key = `${view.runId}:confirm:${revision}${editedOutlines ? `:${JSON.stringify(editedOutlines)}` : ''}`;
  return confirmRunOutline(view.runId, {
    commandId: commandIdFor(key, 'confirm'),
    outlineRevision: revision,
    ...(editedOutlines ? { outlines: editedOutlines } : {}),
  });
}

/**
 * Hold a `countdown` run's outline for the learner's review: the run then
 * waits for {@link confirmOutline} instead of confirming the outline itself.
 */
export async function holdOutline(view: Pick<RunView, 'runId'>): Promise<void> {
  await holdRunOutline(view.runId, { commandId: commandIdFor(`${view.runId}:hold`, 'hold') });
}

/** Re-run the step a paused run stopped at. Answers the seq of the command's commit. */
export async function retryPausedRun(
  view: Pick<RunView, 'runId' | 'failedSeq' | 'error'>,
): Promise<number> {
  const key = `${view.runId}:retry:${view.error?.step ?? ''}:${view.failedSeq}`;
  return (await retryRun(view.runId, { commandId: commandIdFor(key, 'retry') })).seq;
}

/** Generate one failed (or disabled) image or video of the run again. */
export async function retryRunMedia(
  view: Pick<RunView, 'runId' | 'media'>,
  elementId: string,
): Promise<void> {
  const key = `${view.runId}:media:${elementId}:${view.media[elementId]?.seq ?? 0}`;
  await retryRun(view.runId, {
    commandId: commandIdFor(key, 'retry-media'),
    media: { elementId },
  });
}

/**
 * Generate one image or video of a course no run produced again. `failure` is
 * the run of the course that reported it last, if any did, and where in that
 * run: each run counts its own. Answers the run that generates it.
 */
export function generateCourseMedia(
  courseId: string,
  elementId: string,
  failure: { runId: string; seq: number } | undefined,
): Promise<string> {
  const key = `${courseId}:media:${elementId}:${failure ? `${failure.runId}:${failure.seq}` : ''}`;
  return startMediaRun(commandIdFor(key, 'media'), { courseId, elementIds: [elementId] });
}
