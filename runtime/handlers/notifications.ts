/**
 * `GET /v1/notifications`: which of the owner's resources changed, and their
 * latest sequence numbers. `lib/server/notifications/sources.ts` lists them.
 */
import type { OperationHandler } from '@/runtime/server/handler';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';
import {
  readOwnerNotifications,
  type OwnerNotificationFrame,
} from '@/lib/server/notifications/owner-notifications';
import { followFrames, RUN_EVENTS_POLL_INTERVAL_MS } from '@/lib/server/generation/run/stream';

import { ownerRetired } from './owner-command';
import { takeStreamSlot } from './stream-slot';

/**
 * The least time between two reads of one stream. Every page an agent writes
 * wakes it, and a read costs a few milliseconds for an owner with thousands of
 * courses; the first change after a quiet moment is still sent at once.
 */
const READ_GAP_MS = 250;

export const streamNotifications: OperationHandler<'streamNotifications'> = async (context) => {
  const { ownerId } = context.caller.principal;
  if (await isOwnerKnownRetired(ownerId)) return ownerRetired();
  const refusal = takeStreamSlot(context);
  if (refusal) return refusal;
  const read = readOwnerNotifications(ownerId, {
    after: context.afterSeq,
    tail: context.query.tail,
  });
  // Claimed meanwhile: the stream ends, and the client that opens it again is
  // answered as whoever it is by then.
  const retired = new AbortController();
  const frames = followFrames<OwnerNotificationFrame>(
    async (write) => {
      if (await isOwnerKnownRetired(ownerId)) retired.abort();
      else await read(write);
    },
    {
      wakeup: { kind: 'owner-resources', ownerId },
      pollIntervalMs: RUN_EVENTS_POLL_INTERVAL_MS,
      minGapMs: READ_GAP_MS,
      signal: AbortSignal.any([context.signal, retired.signal]),
    },
  );
  return { kind: 'stream', frames: contractFrames(frames) };
};

async function* contractFrames(frames: AsyncIterable<OwnerNotificationFrame>) {
  for await (const frame of frames) {
    if (frame.type === 'caught_up') {
      yield { frame };
      continue;
    }
    const { seq, resource, resourceSeq } = frame;
    yield {
      frame: { type: 'resource_changed' as const, seq, resource, resourceSeq },
      cursor: seq,
    };
  }
}
