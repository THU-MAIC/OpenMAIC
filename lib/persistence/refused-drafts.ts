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

// Keep the write path independent of UI frameworks. Publish a fresh snapshot
// only when the set of drafts offered for recovery changes.
let drafts: ReadonlyMap<number, Draft> = new Map();
const listeners = new Set<() => void>();
export function getRefusedDrafts() {
  return drafts;
}
export function subscribeRefusedDrafts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publishDrafts(next: ReadonlyMap<number, Draft>) {
  drafts = next;
  for (const listener of listeners) listener();
}

export function rememberDraft(session: WriteSession, stage: Stage | null, scenes: Scene[]) {
  if (!stage || session.ownerEpoch !== ownerEpoch) return;
  session.draft = { stage, scenes };
  if (session.refusal) retainRefusedDraft(session);
}
export function retainRefusedDraft(session: WriteSession) {
  if (!session.draft || session.ownerEpoch !== ownerEpoch) return;
  publishDrafts(new Map(drafts).set(session.id, session.draft));
}
export function clearRefusedDrafts() {
  ownerEpoch++;
  publishDrafts(new Map());
}
export function draftFile(draft: Draft) {
  return new Blob([JSON.stringify(draft)], { type: 'application/json' });
}
