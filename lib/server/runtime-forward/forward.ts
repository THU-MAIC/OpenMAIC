/**
 * Calls the Runtime for the owner the web server resolved: the service key,
 * the owner as principal, and nothing the browser could use to be someone else.
 *
 * What travels is built up, not filtered down: the operation's own URL and
 * parameters, the contract's request headers, and only for what a host's hook
 * may refuse the caller's other headers ({@link callerHeaders}).
 */
import {
  encodePrincipal,
  OPERATIONS,
  operationUrl,
  PRINCIPAL_HEADER,
  type OperationId,
  type OperationInfo,
} from '@/runtime/contract/generated/sdk';
import { SERVICE_KEY_ENV } from '@/runtime/server/service-key';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { createLogger } from '@/lib/logger';

import { runtimeEndpoint } from './endpoint';

const log = createLogger('RuntimeForward');

/** The Runtime did not answer, or not to this server. The caller answers 503. */
export class RuntimeUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('The Runtime is not available right now. Try again in a moment.', { cause });
    this.name = 'RuntimeUnavailableError';
  }
}

export interface RuntimeCall {
  readonly operationId: OperationId;
  readonly principal: OwnerPrincipal;
  /** Path and query parameters. */
  readonly input?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Request headers of the contract, such as `idempotency-key`. */
  readonly headers?: Readonly<Record<string, string | undefined>>;
  /** The browser's request headers. Used only for what a host's hook reads them for. */
  readonly caller?: Headers;
  /** JSON, or the bytes of a `PUT` that takes those. */
  readonly body?: BodyInit;
  /** Ends the call, and an open stream, when the browser goes away. */
  readonly signal?: AbortSignal;
}

/** Hop-by-hop headers belong to one connection (RFC 9110, 7.6.1). */
const CONNECTION_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

const NOT_FROM_THE_CALLER = new Set([
  ...CONNECTION_HEADERS,
  // Credentials: this server's take their place.
  'authorization',
  'proxy-authorization',
  PRINCIPAL_HEADER,
  // About the browser's own request to this server.
  'accept-encoding',
  'content-encoding',
  'content-length',
  'expect',
  'host',
]);

function without(headers: Headers, dropped: ReadonlySet<string>): Headers {
  const named = (headers.get('connection') ?? '').toLowerCase().split(',');
  const kept = new Headers(headers);
  for (const name of [...dropped, ...named.map((value) => value.trim())]) {
    if (name) {
      try {
        kept.delete(name);
      } catch {
        // `Connection` named something that is not a header name.
      }
    }
  }
  return kept;
}

/**
 * The browser's headers as the host's `authorizeStart` sees them: all of them
 * (cookies and a host's own headers included) but the credentials above and
 * what concerns the connection only.
 */
export function callerHeaders(headers: Headers): Headers {
  return without(headers, NOT_FROM_THE_CALLER);
}

const NOT_FROM_THE_RUNTIME = new Set([...CONNECTION_HEADERS, 'content-encoding', 'date']);

/** The commands `authorizeStart` is asked about. */
const ADMITTED_WITH_COOKIES: ReadonlySet<OperationId> = new Set<OperationId>([
  'startGeneration',
  'startMediaGeneration',
  'confirmGenerationOutline',
  'retryGeneration',
]);

/**
 * What a hook of the host other than `authorizeStart` is told the page's
 * headers for. It is not given the cookies.
 */
const TOLD_TO_THE_HOST: ReadonlySet<OperationId> = new Set<OperationId>([
  // `authorizeSessionTurn` and `authorizeUpload`.
  'createSession',
  'sendSessionMessage',
  'answerSessionQuestion',
  'registerMaterial',
  'registerImport',
  // `authorizePblTeaching` needs the caller's headers only on commands
  // that can start a new teaching step.
  'launchPblStudy',
  'messagePblStudy',
  'submitPblStudy',
  'confirmPblTask',
  'continuePblMilestone',
  'enterPblScenario',
  'finishPblAct',
  'resumePblStep',
  // The service call hook, for a call made while the page waits.
  'checkProvider',
  'synthesizeSpeech',
  'transcribe',
  'listVoices',
  'registerVoice',
  'deleteVoice',
]);

function hookHeaders({ operationId, caller }: RuntimeCall): Headers {
  if (!caller) return new Headers();
  if (ADMITTED_WITH_COOKIES.has(operationId)) return callerHeaders(caller);
  if (operationId === 'startExport' && getGenerationRunHooks().authorizeExport) {
    return callerHeaders(caller);
  }
  if (!TOLD_TO_THE_HOST.has(operationId)) return new Headers();
  const headers = callerHeaders(caller);
  headers.delete('cookie');
  return headers;
}

/** The Runtime's response headers to pass on. */
export function answerHeaders(response: Response): Headers {
  const headers = without(response.headers, NOT_FROM_THE_RUNTIME);
  // `fetch` has decoded an encoded body: its length is another one.
  if (response.headers.has('content-encoding')) headers.delete('content-length');
  return headers;
}

/**
 * Whether a 401 is about the request, such as a host's refusal, and not about
 * this server's key: that one carries the Runtime's own challenge
 * (`runtime/server/http.ts`), or comes from a proxy in front of the Runtime
 * and is no JSON.
 */
function isRefusalOfTheCaller({ headers }: Response): boolean {
  return (
    headers.get('www-authenticate') !== 'Bearer' &&
    headers.get('content-type')?.startsWith('application/json') === true
  );
}

/**
 * The Runtime's answer, whatever its status; a stream's body is not read
 * here. Throws {@link RuntimeUnavailableError} when there is none.
 */
export async function callRuntime(call: RuntimeCall): Promise<Response> {
  const endpoint = runtimeEndpoint();
  const { method, json }: OperationInfo = OPERATIONS[call.operationId];
  const headers = hookHeaders(call);
  for (const [name, value] of Object.entries(call.headers ?? {})) {
    if (value === undefined) headers.delete(name);
    else headers.set(name, value);
  }
  if (call.body !== undefined) {
    const type = method === 'PUT' && !json ? 'application/octet-stream' : 'application/json';
    headers.set('content-type', type);
  }
  const { ownerId, kind, roles, assurance } = call.principal;
  headers.set('authorization', `Bearer ${endpoint.serviceKey}`);
  headers.set(PRINCIPAL_HEADER, encodePrincipal({ ownerId, kind, roles: [...roles], assurance }));

  let response: Response;
  try {
    response = await fetch(operationUrl(endpoint.url, call.operationId, call.input), {
      method,
      headers,
      body: call.body,
      cache: 'no-store',
      // The credentials are for this address only.
      redirect: 'error',
      signal: call.signal,
    });
  } catch (error) {
    if (!call.signal?.aborted) log.warn(`${call.operationId}: the Runtime is unreachable:`, error);
    throw new RuntimeUnavailableError(error);
  }
  if (response.status === 401 && !isRefusalOfTheCaller(response)) {
    void response.body?.cancel().catch(() => {});
    log.error(
      `The Runtime refused this server's credentials: ${SERVICE_KEY_ENV} must be the same on both`,
    );
    throw new RuntimeUnavailableError();
  }
  return response;
}
