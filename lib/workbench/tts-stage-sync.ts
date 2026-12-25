import { stampNarrationActions } from '@/lib/audio/stamp-narration';
import type { Action } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';
import type { WorkbenchEvent } from '@/lib/workbench/session-store';

interface GenerateTtsDetails {
  stageId?: unknown;
  sceneId?: unknown;
  sceneActions?: unknown;
}

/**
 * Fold a completed generate_tts result into the browser's live scene copy.
 *
 * Checkpoints remain the durable, whole-document synchronization path. This
 * narrow fold closes the live gap between a successful tool card and playback:
 * the completion already carries the exact action array that was persisted,
 * including any long-speech splits performed during synthesis.
 *
 * The result's `stageId` must match the loaded course: generated and imported
 * courses reuse scene ids such as `scene-p1`. A scene with an unsaved local
 * edit keeps its action list; matching narration audio is stamped on instead
 * of replacing the pending edits a queued save is about to capture.
 *
 * Replayed `phase: 'backlog'` frames after SSE reconnect are skipped. The
 * client keeps `caughtUp` true across a dropped connection, so missed
 * completions are delivered to this fold tagged as backlog. Stage freshness
 * may already have loaded a later `patch_stage` edit of the same scene; applying
 * this historical `sceneActions` snapshot would roll playback back, and
 * freshness would not refetch because that revision is already applied.
 */
export function applyGenerateTtsResultToScenes(
  scenes: readonly Scene[],
  event: WorkbenchEvent,
  loadedStageId: string,
  sceneHasUnsavedEdit?: (sceneId: string) => boolean,
): readonly Scene[] {
  if (event.type !== 'tool_execution_end') return scenes;
  if ((event as WorkbenchEvent & { phase?: unknown }).phase === 'backlog') return scenes;

  const data = (event.data ?? {}) as Record<string, unknown>;
  if (data.toolName !== 'generate_tts' || data.isError === true) return scenes;

  const result = data.result as { details?: GenerateTtsDetails } | undefined;
  const details = result?.details;
  if (
    typeof details?.stageId !== 'string' ||
    details.stageId !== loadedStageId ||
    typeof details.sceneId !== 'string' ||
    !Array.isArray(details.sceneActions)
  ) {
    return scenes;
  }

  const sceneIndex = scenes.findIndex((scene) => scene.id === details.sceneId);
  const current = scenes[sceneIndex];
  if (!current) return scenes;

  const sceneActions = details.sceneActions as Action[];
  if (sceneHasUnsavedEdit?.(details.sceneId)) {
    const liveActions = current.actions ?? [];
    const stamped = stampNarrationActions(liveActions, sceneActions);
    if (stamped === liveActions) return scenes;
    const next = [...scenes];
    next[sceneIndex] = { ...current, actions: [...stamped] } as Scene;
    return next;
  }

  const next = [...scenes];
  next[sceneIndex] = {
    ...current,
    actions: sceneActions,
  } as Scene;
  return next;
}

/** Whether a live `tool_execution_end` event completed a server-side `register_voice` clone. */
export function didRegisterVoiceToolSucceed(event: WorkbenchEvent): boolean {
  if (event.type !== 'tool_execution_end') return false;
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (data.toolName !== 'register_voice' || data.isError === true) return false;
  const result = data.result as
    | { details?: { registered?: unknown; requiresVerification?: unknown; voiceId?: unknown } }
    | undefined;
  const details = result?.details;
  if (!details || typeof details.voiceId !== 'string' || !details.voiceId.trim()) return false;
  return details.registered !== false && details.requiresVerification !== true;
}
