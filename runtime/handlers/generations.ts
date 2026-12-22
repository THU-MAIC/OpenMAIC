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
import { KEY_SCOPE_HEADER } from '@/runtime/server/service-key';
import { confirmRunOutline, retryRun } from '@/lib/server/generation/run/commands';
import { generationRunConfig } from '@/lib/server/generation/run/config';
import {
  parseConfirmOutline,
  parseRetry,
  parseRunInput,
  type Parsed,
} from '@/lib/server/generation/run/input';
import { readGenerationRunDetails } from '@/lib/server/generation/run/snapshot';
import { startGenerationRunOnce, startRefusal } from '@/lib/server/generation/run/start';
import {
  discardGenerationRun,
  holdGenerationRunOutline,
  listActiveGenerationRuns,
  readGenerationRun,
  RunCommandConflictError,
  runSnapshot,
  type CommandKey,
  type CommandResult,
} from '@/lib/server/generation/run/store';
import {
  followFrames,
  readRunFrames,
  RUN_EVENTS_POLL_INTERVAL_MS,
  type RunStreamFrame,
} from '@/lib/server/generation/run/stream';

import { takeStreamSlot } from './stream-slot';

const notFound = () => refuse(404, 'NOT_FOUND', 'Not found');

type Accepted = Pick<CommandReceipt, 'seq' | 'state'> & { id: string; duplicate: boolean };

/** Every `Set-Cookie` of a host's refusal, which an object of strings would reduce to the last. */
function headersOf(headers: Headers): ErrorResult['headers'] {
  const cookies = headers.getSetCookie();
  return { ...Object.fromEntries(headers), ...(cookies.length ? { 'set-cookie': cookies } : {}) };
}

/** Run a command and answer its receipt, or the refusal its failure stands for. */
async function command(
  { idempotencyKey }: { idempotencyKey: string },
  apply: () => Promise<Accepted | ErrorResult>,
) {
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
    if (!refusal) throw error;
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
  result
    ? { id, seq: result.seq, state: result.state, duplicate: result.duplicate === true }
    : notFound();

const keyOf = ({
  idempotencyKey,
  caller,
  headers,
}: Pick<RuntimeRequestContext, 'caller' | 'headers'> & {
  idempotencyKey: string;
}): Required<CommandKey> => ({
  commandId: idempotencyKey,
  ownerWide: !(caller.channel === 'service' && headers[KEY_SCOPE_HEADER] === 'resource'),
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

export const listGenerations: OperationHandler<'listGenerations'> = async ({ caller }) => {
  const runs = await listActiveGenerationRuns(caller.principal.ownerId);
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
      const { principal } = context.caller;
      const { runId, seq, duplicate } = await startGenerationRunOnce(
        principal.ownerId,
        input,
        context.idempotencyKey,
        { principal, request: hookRequest(context.headers), origin: 'generation-runs' },
      );
      return { id: runId, seq, state: 'preparing', duplicate };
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
