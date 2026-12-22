/**
 * `GET /v1/notifications`: which of the owner's resources changed, and their
 * latest sequence numbers. Generations are the only resource so far.
 */
import type { OperationHandler } from '@/runtime/server/handler';
import {
  readOwnerNotifications,
  type OwnerNotificationFrame,
} from '@/lib/server/generation/run/owner-notifications';
import { followFrames, RUN_EVENTS_POLL_INTERVAL_MS } from '@/lib/server/generation/run/stream';

import { takeStreamSlot } from './stream-slot';

export const streamNotifications: OperationHandler<'streamNotifications'> = async (context) => {
  const refusal = takeStreamSlot(context);
  if (refusal) return refusal;
  const { ownerId } = context.caller.principal;
  const frames = followFrames(readOwnerNotifications(ownerId, context.afterSeq), {
    wakeup: { kind: 'generation-run-owner', ownerId },
    pollIntervalMs: RUN_EVENTS_POLL_INTERVAL_MS,
    signal: context.signal,
  });
  return { kind: 'stream', frames: contractFrames(frames) };
};

async function* contractFrames(frames: AsyncIterable<OwnerNotificationFrame>) {
  for await (const frame of frames) {
    if (frame.type === 'caught_up') {
      yield { frame };
      continue;
    }
    const { seq, runId, runSeq } = frame;
    yield {
      frame: {
        type: 'resource_changed' as const,
        seq,
        resource: { type: 'generation' as const, id: runId },
        resourceSeq: runSeq,
      },
      cursor: seq,
    };
  }
}
