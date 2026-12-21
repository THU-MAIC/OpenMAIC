import { create } from 'zustand';
import type { Stage, Scene } from '@/lib/types/stage';

// A tab-local escape hatch for an incompatible writer. Never hydrate another
// visit with a rejected snapshot, or persist learner chats and credentials.
type Draft = { stage: Stage; scenes: Scene[] };
let ownerEpoch = 0;
let sequence = 0;
export function newWriteSession() {
  return {
    id: ++sequence,
    ownerEpoch,
    refusal: undefined as unknown,
    draft: undefined as Draft | undefined,
  };
}
export type WriteSession = ReturnType<typeof newWriteSession>;
export const useRefusedDrafts = create<ReadonlyMap<number, Draft>>(() => new Map());
export function rememberDraft(session: WriteSession, stage: Stage | null, scenes: Scene[]) {
  if (!stage || session.ownerEpoch !== ownerEpoch) return;
  session.draft = { stage, scenes };
  if (session.refusal) retainRefusedDraft(session);
}
export function retainRefusedDraft(session: WriteSession) {
  if (!session.draft || session.ownerEpoch !== ownerEpoch) return;
  useRefusedDrafts.setState(
    new Map(useRefusedDrafts.getState()).set(session.id, session.draft),
    true,
  );
}
export function clearRefusedDrafts() {
  ownerEpoch++;
  useRefusedDrafts.setState(new Map(), true);
}
export function draftFile(draft: Draft) {
  return new Blob([JSON.stringify(draft)], { type: 'application/json' });
}
