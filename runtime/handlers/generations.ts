/**
 * The `generations` resource: the generation runs of
 * `lib/server/generation/run/**` in the contract's shapes.
 *
 * Every read and command is scoped to the caller's owner by the run store. A
 * generation of another owner answers the same 404 as an unknown one.
 */
import type { CommandReceipt } from '@/runtime/contract';
import {
  json,
  refuse,
  type ErrorResult,
  type OperationHandler,
  type RuntimeRequestContext,
} from '@/runtime/server/handler';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';
import { confirmRunOutline, retryRun } from '@/lib/server/generation/run/commands';
import { generationRunConfig } from '@/lib/server/generation/run/config';
import {
  parseConfirmOutline,
  parseRetry,
  parseRunInput,
  type Parsed,
} from '@/lib/server/generation/run/input';
import { readGenerationRunDetails } from '@/lib/server/generation/run/snapshot';
import { startMediaGenerationOnce } from '@/lib/server/generation/run/media-start';
import {
  startGenerationRunOnce,
  startRefusal,
  type StartRequest,
} from '@/lib/server/generation/run/start';
import {
  discardGenerationRun,
  holdGenerationRunOutline,
  listActiveGenerationRuns,
  listCourseMediaRuns,
  readGenerationRun,
  RunCommandConflictError,
  runSnapshot,
  type CommandResult,
} from '@/lib/server/generation/run/store';
import {
  followFrames,
  readRunFrames,
  RUN_EVENTS_POLL_INTERVAL_MS,
  type RunStreamFrame,
} from '@/lib/server/generation/run/stream';

import { headersOf, requestHeaders } from './hook-headers';
import { commonRefusal, notFound, ownerRetired, unstorable } from './owner-command';
import { takeStreamSlot } from './stream-slot';

type Accepted = Pick<CommandReceipt, 'seq' | 'state'> & { id: string; duplicate: boolean };

/** Run a command and answer its receipt, or the refusal its failure stands for. */
async function command(
  { idempotencyKey, caller }: Pick<RuntimeRequestContext, 'caller'> & { idempotencyKey: string },
  apply: () => Promise<Accepted | ErrorResult>,
) {
  if (await isOwnerKnownRetired(caller.principal.ownerId)) return ownerRetired();
  try {
    const accepted = await apply();
    if ('kind' in accepted) return accepted;
    const { id, seq, state, duplicate } = accepted;
    return json<'startGeneration'>(202, {
      idempotencyKey,
      duplicate,
      resource: { type: 'generation', id },
      seq,
      state,
    });
  } catch (error) {
    if (error instanceof RunCommandConflictError) {
      const code =
        error.reason === 'command-reused' ? 'IDEMPOTENCY_KEY_REUSED' : 'RUN_STATE_CONFLICT';
      return refuse(409, code, error.message);
    }
    const refusal = startRefusal(error);
    if (!refusal) {
      const common = commonRefusal(error);
      if (common) return common;
      throw error;
    }
    return refuse(
      refusal.status,
      refusal.code,
      refusal.message,
      refusal.headers && headersOf(refusal.headers),
    );
  }
}

/** The part of a command its body holds, with its key, in the run's own normal form. */
function parsed<T>(result: Parsed<T>, apply: (value: T) => Promise<Accepted | ErrorResult>) {
  return result.ok
    ? apply(result.value)
    : Promise.resolve(refuse(400, 'INVALID_REQUEST', result.message));
}

const accepted = (id: string, result: CommandResult | null): Accepted | ErrorResult =>
  result ? { id, seq: result.seq, state: result.state, duplicate: result.duplicate } : notFound();

/** The request the host's `authorizeStart` hook is given. */
const hookRequest = (
  { caller, headers }: Pick<RuntimeRequestContext, 'caller' | 'headers'>,
  path = '',
): StartRequest => ({
  principal: caller.principal,
  request: new Request(`http://localhost/v1/generations${path}`, {
    method: 'POST',
    headers: requestHeaders(headers),
  }),
  origin: 'generation-runs',
});

export const listGenerations: OperationHandler<'listGenerations'> = async ({ caller, query }) => {
  const { ownerId } = caller.principal;
  if (await isOwnerKnownRetired(ownerId)) return ownerRetired();
  const refusal = unstorable(query.courseId);
  if (refusal) return refusal;
  const runs =
    query.courseId === undefined
      ? await listActiveGenerationRuns(ownerId)
      : await listCourseMediaRuns(ownerId, query.courseId);
  const config = generationRunConfig();
  return json(200, {
    generations: runs.map(runSnapshot),
    limits: {
      maxActive: config.maxActiveRunsPerOwner,
      maxWaiting: config.maxWaitingRunsPerOwner,
    },
  });
};

export const startGeneration: OperationHandler<'startGeneration'> = (context) =>
  command(context, () =>
    parsed(parseRunInput(context.body), async (input) => {
      const { runId, seq, state, duplicate } = await startGenerationRunOnce(
        context.caller.principal.ownerId,
        input,
        context.idempotencyKey,
        hookRequest(context),
      );
      return { id: runId, seq, state, duplicate };
    }),
  );

export const startMediaGeneration: OperationHandler<'startMediaGeneration'> = (context) =>
  command(context, async () => {
    const { courseId, elementIds } = context.body;
    const refusal = unstorable(courseId, ...elementIds);
    if (refusal) return refusal;
    const { runId, seq, state, duplicate } = await startMediaGenerationOnce(
      { courseId, elementIds },
      context.idempotencyKey,
      hookRequest(context, '/media'),
    );
    return { id: runId, seq, state, duplicate };
  });

export const confirmGenerationOutline: OperationHandler<'confirmGenerationOutline'> = (context) =>
  command(context, () => {
    const id = context.params.id!;
    return parsed(
      parseConfirmOutline({ ...context.body, commandId: context.idempotencyKey }),
      async (value) =>
        accepted(
          id,
          await confirmRunOutline(id, value, hookRequest(context, `/${id}/confirm-outline`)),
        ),
    );
  });

export const retryGeneration: OperationHandler<'retryGeneration'> = (context) =>
  command(context, () => {
    const id = context.params.id!;
    return parsed(
      parseRetry({ ...context.body, commandId: context.idempotencyKey }),
      async (value) =>
        accepted(id, await retryRun(id, value, hookRequest(context, `/${id}/retry`))),
    );
  });

export const holdGenerationOutline: OperationHandler<'holdGenerationOutline'> = (context) =>
  command(context, async () => {
    const id = context.params.id!;
    const { ownerId } = context.caller.principal;
    return accepted(
      id,
      await holdGenerationRunOutline(id, ownerId, { commandId: context.idempotencyKey }),
    );
  });

export const cancelGeneration: OperationHandler<'cancelGeneration'> = (context) =>
  command(context, async () => {
    const id = context.params.id!;
    const { ownerId } = context.caller.principal;
    return accepted(
      id,
      await discardGenerationRun(id, ownerId, { commandId: context.idempotencyKey }),
    );
  });

export const getGenerationSnapshot: OperationHandler<'getGenerationSnapshot'> = async ({
  caller,
  params,
}) => {
  const { ownerId } = caller.principal;
  if (await isOwnerKnownRetired(ownerId)) return ownerRetired();
  const snapshot = await readGenerationRunDetails(params.id!, ownerId);
  return snapshot ? json(200, snapshot) : notFound();
};

export const streamGenerationEvents: OperationHandler<'streamGenerationEvents'> = async (
  context,
) => {
  const id = context.params.id!;
  const { signal, afterSeq } = context;
  const { ownerId } = context.caller.principal;
  if (await isOwnerKnownRetired(ownerId)) return ownerRetired();
  if (!(await readGenerationRun(id, ownerId))) return notFound();
  const refusal = takeStreamSlot(context);
  if (refusal) return refusal;
  const read = readRunFrames(id, afterSeq);
  // Claimed meanwhile: the stream ends, as the notifications do.
  const retired = new AbortController();
  const frames = followFrames<RunStreamFrame>(
    async (write) => {
      if (await isOwnerKnownRetired(ownerId)) retired.abort();
      else await read(write);
    },
    {
      wakeup: { kind: 'generation-run', runId: id },
      pollIntervalMs: RUN_EVENTS_POLL_INTERVAL_MS,
      signal: AbortSignal.any([signal, retired.signal]),
    },
  );
  return { kind: 'stream', frames: contractFrames(id, frames) };
};

async function* contractFrames(id: string, frames: AsyncIterable<RunStreamFrame>) {
  for await (const frame of frames) {
    switch (frame.type) {
      case 'event': {
        const { seq, ts, type, data } = frame.event;
        yield {
          frame: { generationId: id, seq, ts, type, data, phase: frame.phase },
          cursor: seq,
        };
        break;
      }
      case 'caught_up':
        yield { frame };
        break;
      case 'resync':
        yield {
          frame: {
            type: frame.type,
            reason: 'compacted' as const,
            from: frame.from,
            oldestSeq: frame.oldestSeq,
            snapshot: `/v1/generations/${id}/snapshot`,
          },
        };
    }
  }
}
