/**
 * Stamp narration audio onto a live page without restoring older content.
 *
 * TTS and other write-back paths hold a scene snapshot while synthesis runs.
 * A user edit (or another writer) can land in that window. Audio belongs on a
 * speech line only when that line still says the same text; everything else on
 * the live page is kept.
 */

import type { Action, LegacySpeechAction, SpeechAction } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';

function speechAudio(action: Action): Pick<LegacySpeechAction, 'audioId' | 'audioUrl'> | null {
  if (action.type !== 'speech') return null;
  const speech = action as LegacySpeechAction;
  return { audioId: speech.audioId, audioUrl: speech.audioUrl };
}

/** Copy audio onto live speech lines whose text still matches the synthesized lines. */
export function stampNarrationActions(
  live: readonly Action[],
  synthesized: readonly Action[],
): readonly Action[] {
  const byId = new Map(synthesized.map((action) => [action.id, action]));
  let changed = false;
  const next = live.map((action) => {
    if (action.type !== 'speech') return action;
    const match = byId.get(action.id);
    if (!match || match.type !== 'speech' || match.text !== (action as SpeechAction).text) {
      return action;
    }
    const from = speechAudio(match);
    const current = speechAudio(action);
    if (!from) return action;
    if (from.audioId === current?.audioId && from.audioUrl === current?.audioUrl) return action;
    changed = true;
    const stamped: LegacySpeechAction = {
      ...action,
      ...(from.audioId !== undefined ? { audioId: from.audioId } : {}),
      ...(from.audioUrl !== undefined ? { audioUrl: from.audioUrl } : {}),
    };
    if (from.audioId && from.audioUrl === undefined) delete stamped.audioUrl;
    return stamped;
  });
  return changed ? next : live;
}

/** Keep live page content and title; stamp matching narration audio from `synthesized`. */
export function stampNarrationOntoScene(live: Scene, synthesized: Scene): Scene {
  const liveActions = live.actions ?? [];
  const actions = stampNarrationActions(liveActions, synthesized.actions ?? []);
  if (actions === liveActions) return live;
  return { ...live, actions: [...actions] };
}
