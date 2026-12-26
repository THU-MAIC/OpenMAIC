/**
 * Transitional: `/api/generation-runs/*` on top of the Runtime contract, for
 * clients written against those routes. The web app itself uses `/api/v1/*`.
 * To be deleted with the routes, and `KEY_SCOPE_HEADER` with them.
 *
 * The routes keep reading and checking their requests themselves, so what they
 * refuse and how they say it is unchanged. This module holds what the
 * contract says differently:
 *
 * | The routes | The contract | Here |
 * | --- | --- | --- |
 * | `{ success: false, errorCode, error }` | `{ error: { code, message } }` | {@link legacyRefusal} |
 * | a `commandId` is compared within its run, by command type | a key is compared among all of the owner's commands, with its content | `KEY_SCOPE_HEADER` |
 * | a command answers the run's `state` | the receipt's `state` | {@link forwardCommand} |
 * | a start answers the run | a receipt | {@link readRun} after it |
 * | runs in lists carry no media details | only the snapshot is served by id | {@link withoutDetails} |
 * | the owner stream carries whole runs | references | {@link ownerRunFrames} |
 */
import {
  readFrames,
  type CommandReceipt,
  type ErrorBody,
  type GenerationList,
  type GenerationListItem,
  type GenerationSnapshot,
  type GenerationStreamFrame,
  type NotificationFrame,
} from '@/runtime/contract/generated/sdk';
import { KEY_SCOPE_HEADER } from '@/runtime/server/service-key';
import { ownerApiError, ownerNotFound } from '@/lib/server/agent-runtime/route-response';
import type { ApiErrorCode } from '@/lib/server/api-response';
import {
  RUN_SSE_HEARTBEAT_INTERVAL_MS,
  sseFrame,
  sseHeaders,
} from '@/lib/server/generation/run/sse';
import { resolveResponseSetCookies } from '@/lib/server/identity/set-cookie';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { ownerRetiredResponse } from '@/lib/persistence/owner-merges';

import { answerHeaders, callRuntime, RuntimeUnavailableError, type RuntimeCall } from './forward';

type Forwarded<T> = { ok: true; value: T } | { ok: false; response: Response };

/** What describes the Runtime's own answer, not the refusal it carries. */
const ANSWER_ONLY = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'x-content-type-options',
]);

/** The Runtime's refusal in the routes' envelope, with the headers a host's refusal set. */
async function legacyRefusal(answer: Response, responseHeaders: Headers): Promise<Response> {
  if (answer.status === 404) return ownerNotFound(responseHeaders);
  const { error } = (await answer.json()) as ErrorBody;
  if (answer.status === 500) throw new Error(`The Runtime failed: ${error.message}`);
  // The one conflict the routes know.
  const code = error.code === 'IDEMPOTENCY_KEY_REUSED' ? 'RUN_STATE_CONFLICT' : error.code;
  const response = ownerApiError(
    code as ApiErrorCode,
    answer.status,
    error.message,
    responseHeaders,
  );
  for (const [name, value] of answerHeaders(answer)) {
    if (!ANSWER_ONLY.has(name)) response.headers.append(name, value);
  }
  return response;
}

function unavailable(error: unknown, responseHeaders: Headers): Response {
  if (!(error instanceof RuntimeUnavailableError)) throw error;
  const response = ownerApiError('RUNTIME_UNAVAILABLE', 503, error.message, responseHeaders);
  response.headers.set('Retry-After', '5');
  return response;
}

/** One JSON operation, or the response that says why not. Throws for a fault of the Runtime. */
export async function forwardJson<T>(
  call: RuntimeCall,
  responseHeaders: Headers,
): Promise<Forwarded<T>> {
  try {
    const answer = await callRuntime(call);
    if (!answer.ok) return { ok: false, response: await legacyRefusal(answer, responseHeaders) };
    return { ok: true, value: (await answer.json()) as T };
  } catch (error) {
    return { ok: false, response: unavailable(error, responseHeaders) };
  }
}

/** A command under the route's `commandId`. */
export async function forwardCommand(
  operationId: 'confirmGenerationOutline' | 'holdGenerationOutline' | 'retryGeneration',
  principal: OwnerPrincipal,
  id: string,
  commandId: string,
  body: object | undefined,
  responseHeaders: Headers,
): Promise<Forwarded<{ state: string; seq: number }>> {
  const forwarded = await forwardJson<CommandReceipt>(
    {
      operationId,
      principal,
      input: { id },
      headers: { 'idempotency-key': commandId, [KEY_SCOPE_HEADER]: 'resource' },
      body: body && JSON.stringify(body),
    },
    responseHeaders,
  );
  if (!forwarded.ok) return forwarded;
  const { state, seq } = forwarded.value;
  return { ok: true, value: { state: state!, seq } };
}

export function readRun(principal: OwnerPrincipal, id: string, responseHeaders: Headers) {
  return forwardJson<GenerationSnapshot>(
    { operationId: 'getGenerationSnapshot', principal, input: { id } },
    responseHeaders,
  );
}

/** A run as the routes answer it outside of `GET /api/generation-runs/:id`. */
export function withoutDetails(snapshot: GenerationSnapshot): GenerationListItem {
  const {
    media: _media,
    materialKinds: _materialKinds,
    materialTruncated: _materialTruncated,
    ...run
  } = snapshot;
  if (!run.error) return run;
  const { failureSeq: _failureSeq, ...error } = run.error;
  return { ...run, error };
}

// ── Streams ──

/** Open a stream operation and send what `encode` makes of it, or the refusal in plain text. */
export async function forwardStream(
  call: RuntimeCall & { signal: AbortSignal },
  responseHeaders: Headers,
  encode: (answer: Response, signal: AbortSignal) => AsyncGenerator<string>,
): Promise<Response> {
  const abort = new AbortController();
  const signal = AbortSignal.any([call.signal, abort.signal]);
  let answer: Response;
  try {
    answer = await callRuntime({ ...call, signal });
  } catch (error) {
    return unavailable(error, responseHeaders);
  }
  if (!answer.ok) {
    void answer.body?.cancel().catch(() => {});
    if (answer.status === 404) return ownerNotFound(responseHeaders);
    if (answer.status === 403) {
      // The only one a stream answers: `OWNER_RETIRED`.
      return resolveResponseSetCookies(ownerRetiredResponse(responseHeaders));
    }
    if (answer.status !== 429) throw new Error(`The Runtime answered ${answer.status}`);
    responseHeaders.set('Retry-After', answer.headers.get('retry-after') ?? '5');
    return new Response('Too many open generation run streams', {
      status: 429,
      headers: responseHeaders,
    });
  }
  const frames = encode(answer, signal);
  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    clearInterval(heartbeat);
    abort.abort();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      heartbeat = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(': ping\n\n'));
      }, RUN_SSE_HEARTBEAT_INTERVAL_MS);
    },
    async pull(controller) {
      // However the Runtime's stream ends, this one ends: the client connects
      // again and goes on from its last event.
      const next = await frames.next().catch(() => ({ done: true as const, value: undefined }));
      if (abort.signal.aborted) return;
      if (!next.done) {
        controller.enqueue(encoder.encode(next.value));
        return;
      }
      stop();
      controller.close();
    },
    cancel: stop,
  });
  return new Response(stream, { headers: sseHeaders(responseHeaders) });
}

/** `GET /api/generation-runs/:id/events`. */
export async function* runEventFrames(id: string, answer: Response): AsyncGenerator<string> {
  for await (const frame of readFrames<GenerationStreamFrame>(answer)) {
    if ('generationId' in frame) {
      const { generationId, ...event } = frame;
      yield sseFrame(frame.type, { runId: generationId, ...event }, frame.seq);
    } else if (frame.type === 'resync') {
      const { type, reason, from, oldestSeq } = frame;
      const snapshot = `/api/generation-runs/${id}`;
      yield sseFrame(type, { type, reason, from, snapshot, oldestSeq });
    } else {
      yield sseFrame(frame.type, frame);
    }
  }
}

/**
 * `GET /api/generation-runs/events`: every active run once the notifications
 * have caught up, then each run a notification names, read when it is named.
 * A read that fails ends the stream, and the client starts over with the list.
 */
export function ownerRunFrames(principal: OwnerPrincipal) {
  return async function* (answer: Response, signal: AbortSignal): AsyncGenerator<string> {
    const read = async <T>(call: Omit<RuntimeCall, 'principal' | 'signal'>): Promise<T | null> => {
      const response = await callRuntime({ ...call, principal, signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`The Runtime answered ${response.status}`);
      return (await response.json()) as T;
    };
    /** The last seq sent per run, once the list was sent. */
    let sent: Map<string, number> | undefined;
    for await (const frame of readFrames<NotificationFrame>(answer)) {
      if (frame.type === 'caught_up') {
        const list = await read<GenerationList>({ operationId: 'listGenerations' });
        const runs = list!.generations;
        yield sseFrame('runs', { type: 'runs', runs });
        sent = new Map(runs.map((run) => [run.id, run.seq]));
      } else if (sent && frame.type === 'resource_changed') {
        const { type, id } = frame.resource;
        if (type !== 'generation') continue;
        if ((sent.get(id) ?? -1) >= frame.resourceSeq) continue;
        const snapshot = await read<GenerationSnapshot>({
          operationId: 'getGenerationSnapshot',
          input: { id },
        });
        if (!snapshot) continue;
        sent.set(id, snapshot.seq);
        yield sseFrame('run', { type: 'run', run: withoutDetails(snapshot) });
      }
    }
  };
}
