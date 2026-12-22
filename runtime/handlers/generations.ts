/**
 * The `generations` resource: the generation runs of
 * `lib/server/generation/run/**`, which the web routes serve too, in the
 * contract's shapes.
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
  type StreamItem,
} from '@/runtime/server/handler';
import { confirmRunOutline, retryRun } from '@/lib/server/generation/run/commands';
import {
  parseConfirmOutline,
  parseRetry,
  parseRunInput,
  type Parsed,
} from '@/lib/server/generation/run/input';
import { readGenerationRunDetails } from '@/lib/server/generation/run/snapshot';
import { acquireRunStreamSlot } from '@/lib/server/generation/run/sse';
import { startGenerationRunOnce, startRefusal } from '@/lib/server/generation/run/start';
import {
  discardGenerationRun,
  holdGenerationRunOutline,
  readGenerationRun,
  RunCommandConflictError,
  type CommandKey,
  type CommandResult,
} from '@/lib/server/generation/run/store';
import {
  followFrames,
  readRunFrames,
  RUN_EVENTS_POLL_INTERVAL_MS,
  type RunStreamFrame,
} from '@/lib/server/generation/run/stream';

const notFound = () => refuse(404, 'NOT_FOUND', 'Not found');

type Accepted = Pick<CommandReceipt, 'seq'> & { id: string; duplicate: boolean };

/** Run a command and answer its receipt, or the refusal its failure stands for. */
async function command(
  { idempotencyKey }: { idempotencyKey: string },
  apply: () => Promise<Accepted | ErrorResult>,
) {
  try {
    const accepted = await apply();
    if ('kind' in accepted) return accepted;
    const { id, seq, duplicate } = accepted;
    return json<'startGeneration'>(202, {
      idempotencyKey,
      duplicate,
      resource: { type: 'generation', id },
      seq,
    });
  } catch (error) {
    if (error instanceof RunCommandConflictError) {
      const code =
        error.reason === 'command-reused' ? 'IDEMPOTENCY_KEY_REUSED' : 'RUN_STATE_CONFLICT';
      return refuse(409, code, error.message);
    }
    const refusal = startRefusal(error);
    if (!refusal) throw error;
    return refuse(
      refusal.status,
      refusal.code,
      refusal.message,
      refusal.headers && Object.fromEntries(refusal.headers),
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
  result ? { id, seq: result.seq, duplicate: result.duplicate === true } : notFound();

const keyOf = (context: { idempotencyKey: string }): Required<CommandKey> => ({
  commandId: context.idempotencyKey,
  ownerWide: true,
});

/**
 * The request the host's `authorizeStart` hook is given: the caller's
 * headers, which the transport stripped of the runtime's own credentials.
 */
function hookRequest(headers: RuntimeRequestContext['headers']): Request {
  const forwarded = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) forwarded.set(name, value);
  }
  return new Request('http://localhost/v1/generations', { method: 'POST', headers: forwarded });
}

export const startGeneration: OperationHandler<'startGeneration'> = (context) =>
  command(context, () =>
    parsed(parseRunInput(context.body), async (input) => {
      const { principal } = context.caller;
      const { runId, seq, duplicate } = await startGenerationRunOnce(
        principal.ownerId,
        input,
        context.idempotencyKey,
        { principal, request: hookRequest(context.headers), origin: 'generation-runs' },
      );
      return { id: runId, seq, duplicate };
    }),
  );

export const confirmGenerationOutline: OperationHandler<'confirmGenerationOutline'> = (context) =>
  command(context, () => {
    const id = context.params.id!;
    const key = keyOf(context);
    return parsed(parseConfirmOutline({ ...context.body, ...key }), async (value) =>
      accepted(
        id,
        await confirmRunOutline(id, context.caller.principal.ownerId, { ...value, ...key }),
      ),
    );
  });

export const retryGeneration: OperationHandler<'retryGeneration'> = (context) =>
  command(context, () => {
    const id = context.params.id!;
    const key = keyOf(context);
    return parsed(parseRetry({ ...context.body, ...key }), async (value) =>
      accepted(id, await retryRun(id, context.caller.principal.ownerId, { ...value, ...key })),
    );
  });

export const holdGenerationOutline: OperationHandler<'holdGenerationOutline'> = (context) =>
  command(context, async () => {
    const id = context.params.id!;
    const { ownerId } = context.caller.principal;
    return accepted(id, await holdGenerationRunOutline(id, ownerId, keyOf(context)));
  });

export const cancelGeneration: OperationHandler<'cancelGeneration'> = (context) =>
  command(context, async () => {
    const id = context.params.id!;
    const { ownerId } = context.caller.principal;
    return accepted(id, await discardGenerationRun(id, ownerId, keyOf(context)));
  });

export const getGenerationSnapshot: OperationHandler<'getGenerationSnapshot'> = async ({
  caller,
  params,
}) => {
  const snapshot = await readGenerationRunDetails(params.id!, caller.principal.ownerId);
  return snapshot ? json(200, snapshot) : notFound();
};

/**
 * Take one of the owner's stream slots until the exchange is over, or answer
 * the refusal.
 */
function takeStreamSlot({ caller, signal }: Pick<RuntimeRequestContext, 'caller' | 'signal'>) {
  const release = acquireRunStreamSlot(caller.principal.ownerId);
  if (!release) {
    return refuse(429, 'TOO_MANY_STREAMS', 'Too many open streams; close one and try again', {
      'retry-after': '5',
    });
  }
  if (signal.aborted) release();
  else signal.addEventListener('abort', release, { once: true });
  return null;
}

export const streamGenerationEvents: OperationHandler<'streamGenerationEvents'> = async (
  context,
) => {
  const id = context.params.id!;
  const { signal, afterSeq } = context;
  if (!(await readGenerationRun(id, context.caller.principal.ownerId))) return notFound();
  const refusal = takeStreamSlot(context);
  if (refusal) return refusal;
  const frames = followFrames(readRunFrames(id, afterSeq), {
    wakeup: { kind: 'generation-run', runId: id },
    pollIntervalMs: RUN_EVENTS_POLL_INTERVAL_MS,
    signal,
  });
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
