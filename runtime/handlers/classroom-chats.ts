import { DocumentNotFoundError } from '@openmaic/storage';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { isQueryableStageId } from '@/lib/persistence/runtime-tombstone-guard';
import { followFrames, RUN_EVENTS_POLL_INTERVAL_MS } from '@/lib/server/generation/run/stream';
import { classroomReader, type Delivery } from '@/lib/server/native-chat/read';
import { classroomScope } from '@/lib/server/native-chat/admission';
import { Unavailable } from '@/lib/server/native-chat/turn-log';
import {
  json,
  refuse,
  type OperationHandler,
  type RuntimeRequestContext,
} from '@/runtime/server/handler';
import { classroomAccess, ClassroomAccessError } from './classroom-access';
import { commonRefusal, notFound } from './owner-command';
import { takeStreamSlot } from './stream-slot';

async function open({ params, caller, signal }: RuntimeRequestContext) {
  const id = params.id!;
  if (!isQueryableStageId(id)) throw new Unavailable();
  const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const scope = await classroomScope(provider, caller.principal.ownerId, id);
  const access = classroomAccess(provider.pool, caller.principal, scope.stageId, signal);
  await access.check();
  const reader = classroomReader(provider, scope);
  const tail = await reader.current();
  return { reader, access, tail };
}

function temporarilyUnavailable(message: string) {
  return refuse(503, 'RUNTIME_UNAVAILABLE', message, { 'retry-after': '2' });
}

function refusal(error: unknown) {
  if (error instanceof Unavailable || error instanceof DocumentNotFoundError) return notFound();
  if (error instanceof ClassroomAccessError)
    return temporarilyUnavailable('Course access unavailable');
  const known = commonRefusal(error);
  if (known) return known;
  throw error;
}

export const getClassroomChatSnapshot: OperationHandler<'getClassroomChatSnapshot'> = async (
  context,
) => {
  try {
    const { reader, access, tail } = await open(context);
    let target = tail;
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = await reader.snapshot(target, access.signal);
      await access.check();
      const latest = await reader.head();
      if (latest.state.controlSeq === target.state.controlSeq) return json(200, snapshot);
      target = latest;
    }
    return temporarilyUnavailable('Chat changed during read');
  } catch (error) {
    return refusal(error);
  }
};

export const streamClassroomChatEvents: OperationHandler<'streamClassroomChatEvents'> = async (
  context,
) => {
  try {
    const { reader, access, tail } = await open(context);
    if (context.afterSeq > tail.seq + 1)
      return refuse(400, 'INVALID_REQUEST', 'Cursor ahead of the chat');
    const stop = new AbortController();
    const signal = AbortSignal.any([access.signal, stop.signal]);
    const busy = takeStreamSlot({ caller: context.caller, signal });
    if (busy) return busy;
    const read = reader.follow(context.afterSeq, tail, signal);
    const pending = followFrames<Delivery>(
      async (emit) => {
        try {
          await read(emit);
        } catch (error) {
          if (error instanceof Unavailable || signal.aborted) stop.abort();
          else throw error;
        }
      },
      {
        signal,
        wakeup: { kind: 'classroom-chat', id: reader.sessionId },
        pollIntervalMs: RUN_EVENTS_POLL_INTERVAL_MS,
      },
    );
    async function* frames() {
      try {
        for await (const item of access.guard(pending)) {
          if (signal.aborted) return;
          const { frame, done } = await reader.deliver(item, signal, access.checkStream);
          if (signal.aborted) return;
          yield 'phase' in frame ? { frame, cursor: frame.seq } : { frame };
          if (done) return;
        }
      } catch (error) {
        if (
          signal.aborted ||
          error instanceof Unavailable ||
          error instanceof DocumentNotFoundError ||
          error instanceof ClassroomAccessError
        )
          return;
        throw error;
      } finally {
        stop.abort();
      }
    }
    return { kind: 'stream', frames: frames() };
  } catch (error) {
    return refusal(error);
  }
};
