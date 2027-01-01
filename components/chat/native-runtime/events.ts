import {
  readFrames,
  RuntimeApiError,
  type RuntimeClient,
  type ClassroomChatSnapshot,
  type ClassroomChatEvent,
  type ClassroomChatStreamFrame,
} from '@/runtime/contract/generated/sdk';

// A successful re-open also rechecks access. Do not let a stream interruption
// retry any write, or let the cursor of an accepted command skip unread output.
export async function follow(
  client: RuntimeClient,
  turn: ClassroomChatSnapshot,
  signal: AbortSignal,
  change: (event: ClassroomChatEvent) => void,
  caughtUp: () => void,
  resync: () => void,
) {
  let failures = 0;
  while (!signal.aborted) {
    const afterSeq = turn.seq;
    let caught = false;
    try {
      const response = await client.streamClassroomChatEvents(
        { id: turn.id, afterSeq },
        { signal },
      );
      for await (const event of readFrames<ClassroomChatStreamFrame>(response)) {
        if (signal.aborted) return;
        if (event.type === 'resync') return resync();
        if (event.type === 'caught_up') {
          if (event.from !== afterSeq || event.seq < turn.seq) return resync();
          turn.seq = event.seq;
          caught = true;
          caughtUp();
          if (signal.aborted) return;
          continue;
        }
        if (event.id !== turn.id || event.seq < turn.seq) return resync();
        if (event.seq === turn.seq) continue;
        if (event.phase === 'live') failures = 0;
        change(event);
        if (signal.aborted) return;
      }
      if (caught && turn.status !== 'running') return;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RuntimeApiError && error.status < 500) throw error;
    }
    if (++failures > 3) throw new Error('Classroom stream disconnected');
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (failures - 1)));
  }
}
