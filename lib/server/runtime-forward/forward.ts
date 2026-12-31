/**
 * An operation called for the owner a browser's request resolved to, and
 * nothing the browser could use to be someone else.
 *
 * What travels is built up, not filtered down: the operation's own parameters,
 * the contract's request headers, and only for what a host's hook may refuse
 * the caller's other headers ({@link callerHeaders}).
 */
import {
  OPERATIONS,
  PRINCIPAL_HEADER,
  type OperationId,
  type OperationInfo,
} from '@/runtime/contract/generated/sdk';
import type { ReadBytes } from '@/runtime/server/request';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

export interface RuntimeCall {
  readonly operationId: OperationId;
  readonly principal: OwnerPrincipal;
  /** Path and query parameters. */
  readonly input?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Request headers of the contract, such as `idempotency-key`. */
  readonly headers?: Readonly<Record<string, string | undefined>>;
  /** The browser's request headers. Used only for what a host's hook reads them for. */
  readonly caller?: Headers;
  /** The body, still on its way: JSON, or the bytes of a `PUT` that takes those. */
  readonly readBytes?: ReadBytes;
  /** Ends the call, and an open stream, when the browser goes away. */
  readonly signal?: AbortSignal;
}

/** Runs the operation in this process (`runtime/server/in-process.ts`). */
export type CallRuntime = (call: RuntimeCall) => Promise<Response>;

/** A JSON body that is here already. */
export const jsonBody = (body: unknown): ReadBytes => {
  const bytes = Buffer.from(JSON.stringify(body));
  return async (maxBytes) => (bytes.byteLength <= maxBytes ? bytes : null);
};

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
  // Credentials and cookies: the owner they resolved to takes their place.
  'authorization',
  'proxy-authorization',
  'cookie',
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
 * The browser's headers as a host's admission or service-call hook sees them:
 * all of them (including a host's own custom headers) except credentials,
 * cookies and what concerns the connection only.
 */
export function callerHeaders(headers: Headers): Headers {
  return without(headers, NOT_FROM_THE_CALLER);
}

const NOT_FROM_THE_RUNTIME = new Set([...CONNECTION_HEADERS, 'content-encoding', 'date']);

/**
 * Operations whose caller headers (without credentials or cookies) are
 * forwarded for a host hook.
 */
const TOLD_TO_THE_HOST: ReadonlySet<OperationId> = new Set<OperationId>([
  // `authorizeStart` and `authorizeExport`.
  'startGeneration',
  'startMediaGeneration',
  'confirmGenerationOutline',
  'retryGeneration',
  'startExport',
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
  if (!caller || !TOLD_TO_THE_HOST.has(operationId)) return new Headers();
  return callerHeaders(caller);
}

/** What an operation is told of a call's headers, without who it is for. */
export function operationHeaders(call: RuntimeCall): Headers {
  const headers = hookHeaders(call);
  for (const [name, value] of Object.entries(call.headers ?? {})) {
    if (value === undefined) headers.delete(name);
    else headers.set(name, value);
  }
  if (call.readBytes) {
    const { method, json }: OperationInfo = OPERATIONS[call.operationId];
    const type = method === 'PUT' && !json ? 'application/octet-stream' : 'application/json';
    headers.set('content-type', type);
  }
  return headers;
}

/** The Runtime's response headers to pass on. */
export function answerHeaders(response: Response): Headers {
  const headers = without(response.headers, NOT_FROM_THE_RUNTIME);
  // `fetch` has decoded an encoded body: its length is another one.
  if (response.headers.has('content-encoding')) headers.delete('content-length');
  return headers;
}
