/**
 * The one place a request to a service meets the host's hook. The transports
 * (`lib/server/audio-provider-fetch.ts`, `lib/server/proxy-fetch.ts`, the
 * deployment's model transport) send through {@link serviceFetch}; a request
 * outside a service call, or with no hook registered, is just sent.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';
import { refusalOf } from '@/lib/server/generation-run-hooks/admission';
import { isPlainObject } from '@/lib/server/host-hook-attributes';

import { ServiceCallHookError, ServiceCallRefusedError } from './refusal';
import { getServiceCallHooks } from './registry';
import { callerScope, serviceScope } from './scope';
import type { ServiceCallContext, ServiceCallKind } from './types';

const log = createLogger('ServiceCalls');

type Send<Input extends string | URL | Request> = (
  input: Input | string,
  init?: RequestInit,
) => Promise<Response>;

/** Kinds whose every request is work of its own; see `runServiceCall`. */
const SEPARATE_REQUESTS: ReadonlySet<ServiceCallKind> = new Set(['llm', 'web-search', 'web-fetch']);

/** `init` with what the host set or removed on the headers of the request it was shown. */
function withHeaderChanges(
  init: RequestInit | undefined,
  shown: Headers,
  now: Headers,
): RequestInit | undefined {
  const set = [...now].filter(([name, value]) => shown.get(name) !== value);
  const removed = [...shown.keys()].filter((name) => !now.has(name));
  if (!set.length && !removed.length) return init;
  // Not the shown headers: a multipart body is encoded again, with another boundary.
  const headers = new Headers(init?.headers);
  for (const [name, value] of set) headers.set(name, value);
  for (const name of removed) headers.delete(name);
  return { ...init, headers };
}

/** `init` for another request: its method, headers and body; the transport's own options stay. */
async function initOf(request: Request, init: RequestInit | undefined): Promise<RequestInit> {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  const body = !request.body
    ? undefined
    : typeof init?.body === 'string'
      ? await request.text()
      : new Uint8Array(await request.arrayBuffer());
  return { ...init, method: request.method, headers, body };
}

/** `work`, or the abort reason once the caller stopped waiting. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function isResponse(value: unknown): value is Response {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Response).status === 'number' &&
    typeof (value as Response).arrayBuffer === 'function'
  );
}

/** Whether a hook is asked about what is sent here. */
function hookedCall() {
  const service = serviceScope();
  const hooks = service && getServiceCallHooks();
  return hooks && { service, hooks };
}

/**
 * Send a request through the host's hook. `fixed` is a request the provider's
 * own SDK signs and sends: the host may refuse it and read its response, and a
 * changed one fails.
 */
export async function serviceFetch<Input extends string | URL | Request>(
  input: Input,
  init: RequestInit | undefined,
  send: Send<Input>,
  { fixed = false }: { fixed?: boolean } = {},
): Promise<Response> {
  const hooked = hookedCall();
  if (!hooked) return send(input, init);
  const { service, hooks } = hooked;
  const caller = callerScope();
  // One refusal ends the call: an adapter's own retries do not ask again.
  if (service.refused) throw service.refused;

  const followUp = service.acceptedCallId !== undefined;
  const context: ServiceCallContext = Object.freeze({
    ...caller?.caller,
    ...(caller?.caller.headers ? { headers: new Headers(caller.caller.headers) } : {}),
    kind: service.kind,
    purpose: service.purpose,
    ...(service.document ? { document: service.document } : {}),
    callId: service.acceptedCallId ?? randomUUID(),
    followUp,
  });
  // The dispatcher belongs to the transport's own undici, not to the platform's Request.
  const { dispatcher: _dispatcher, ...shownInit } = (init ?? {}) as RequestInit & {
    dispatcher?: unknown;
  };
  const request = new Request(input, { ...shownInit, duplex: 'half' } as RequestInit);
  const shownHeaders = new Headers(request.headers);

  const transportErrors = new Set<unknown>();
  const next = async (sent: Request): Promise<Response> => {
    const same = sent === request;
    const sentInit = same
      ? withHeaderChanges(init, shownHeaders, sent.headers)
      : await initOf(sent, init);
    if (fixed && sentInit !== init) {
      throw new Error(
        'This request is signed and sent by the SDK of its service: it cannot change',
      );
    }
    try {
      return await send(same ? input : sent.url, sentInit);
    } catch (error) {
      transportErrors.add(error);
      throw error;
    }
  };

  const label = `fetch (${hooks.name})`;
  let answer: unknown;
  try {
    answer = await untilAborted(
      Promise.resolve(hooks.fetch(context, request, next)),
      init?.signal ?? (input instanceof Request ? input.signal : undefined),
    );
  } catch (error) {
    if (transportErrors.has(error) || request.signal.aborted) throw error;
    log.warn(`${label} failed on a ${context.kind} request (${context.purpose})`, error);
    throw new ServiceCallHookError(`The service call hook failed: ${label}`, error);
  }

  if (isPlainObject(answer) && answer.allow === false) {
    let refusal: ReturnType<typeof refusalOf>;
    try {
      refusal = refusalOf(answer, label);
      // As for the other hooks: a 401 is about the web server's own key to the Runtime.
      if (refusal.status === 401 || refusal.status > 499) {
        throw new Error(`${label} refused with ${refusal.status}; use a 4xx other than 401`);
      }
    } catch (error) {
      throw new ServiceCallHookError((error as Error).message, error);
    }
    const { status, code, message, headers } = refusal;
    const refused = new ServiceCallRefusedError(status, code, message, headers);
    service.refused = refused;
    if (caller) caller.refused = refused;
    throw refused;
  }
  if (!isResponse(answer)) {
    throw new ServiceCallHookError(`${label} answered neither a response nor a refusal`);
  }
  if (answer.bodyUsed) {
    throw new ServiceCallHookError(`${label} read the response; read response.clone() instead`);
  }
  if (answer.ok && !followUp && !SEPARATE_REQUESTS.has(service.kind)) {
    service.acceptedCallId = context.callId;
  }
  return answer;
}

/**
 * A call the provider's own SDK signs and sends, as a request the host can
 * refuse and whose response body it can read.
 */
export async function serviceSdkCall<T>(
  url: string,
  call: () => Promise<T>,
  bodyOf: (result: T) => unknown,
): Promise<T> {
  if (!hookedCall()) return call();
  let sent: { result: T } | undefined;
  await serviceFetch(
    url,
    { method: 'POST' },
    async () => {
      sent = { result: await call() };
      return Response.json(bodyOf(sent.result) ?? null);
    },
    { fixed: true },
  );
  if (!sent) throw new ServiceCallHookError('The service call hook did not send an SDK request');
  return (sent as { result: T }).result;
}
