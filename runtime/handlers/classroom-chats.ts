import { createHash } from 'node:crypto';
import { DocumentNotFoundError } from '@openmaic/storage';
import { isOwnerRetired } from '@/lib/persistence/owner-merges';
import { abortable } from '@/lib/server/agent-runtime/abortable';
import { listNativeChats, type ChatPosition } from '@/lib/server/native-chat/list';
import { CLASSROOM_QUESTION_PREVIEW, DEFAULT_CLASSROOM_CHAT_PAGE } from '@/runtime/contract';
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
import { classroomAccess, ClassroomAccessError, CHECK_TIMEOUT_MS } from './classroom-access';
import { commonRefusal, notFound, ownerRetired } from './owner-command';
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

// Bind the position to one course without copying an unbounded course id
// into the next URL. The caller, never the cursor, determines ownership.
function encodeCursor(courseId: string, { createdAt, id }: ChatPosition) {
  const course = createHash('sha256').update(courseId).digest('base64url');
  return Buffer.from(JSON.stringify([course, createdAt, id])).toString('base64url');
}

function decodeCursor(courseId: string, cursor: string): ChatPosition | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(value)) return null;
    const [, createdAt, id] = value;
    if (
      !Number.isSafeInteger(createdAt) ||
      !Number.isFinite(new Date(createdAt).getTime()) ||
      typeof id !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
    )
      return null;
    const position = { createdAt, id };
    return encodeCursor(courseId, position) === cursor ? position : null;
  } catch {
    return null;
  }
}

export const listClassroomChats: OperationHandler<'listClassroomChats'> = async ({
  caller,
  query,
  signal,
}) => {
  const { courseId, cursor, limit = DEFAULT_CLASSROOM_CHAT_PAGE } = query;
  const after = cursor === undefined ? undefined : decodeCursor(courseId, cursor);
  if (after === null) return refuse(400, 'INVALID_REQUEST', 'Invalid classroom chat cursor');
  const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const { ownerId } = caller.principal;
  const access = classroomAccess(provider.pool, caller.principal, courseId, signal);
  try {
    await access.check();
    const { chats, next } = await listNativeChats(
      provider.pool,
      ownerId,
      courseId,
      limit,
      CLASSROOM_QUESTION_PREVIEW,
      after,
    );
    await access.check();
    // Claiming an anonymous chat changes its owner even if the course
    // remains readable. Withhold the page if that check cannot finish.
    let retired: boolean;
    try {
      retired = await abortable(
        isOwnerRetired(provider.pool, ownerId),
        AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
      );
    } catch {
      return temporarilyUnavailable('Identity check unavailable');
    }
    if (retired) return ownerRetired();
    return json(200, { chats, ...(next && { nextCursor: encodeCursor(courseId, next) }) });
  } catch (error) {
    return refusal(error);
  }
};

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
