/**
 * The client half of the generated SDK (`./generated/sdk.ts`). Everything
 * after the marker line is appended to the generated types, so it may only
 * use what the generated file declares.
 */
import {
  IDEMPOTENCY_KEY_HEADER,
  OPERATIONS,
  PRINCIPAL_HEADER,
  type ErrorBody,
  type OperationId,
  type OperationInfo,
  type Principal,
  type RuntimeClient,
} from './generated/sdk';

// ── appended to the generated SDK from here ──
export interface RuntimeClientOptions {
  /** The runtime's address, such as the `url` of its connection file. In a browser it may be a path. */
  baseUrl: string;
  /**
   * The local token, or the service key. Left out where something in front of
   * the runtime authenticates the caller, as the web app does for its pages.
   */
  token?: string;
  /** With the service key: the owner the call acts for, sent in the principal header. */
  principal?: Principal;
  fetch?: typeof fetch;
  /** Decode successful JSON responses. Files and event streams pass through unread. */
  readJson?: (response: Response) => Promise<unknown>;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Let the request finish when the page is left. Browsers limit its body to 64 KiB. */
  keepalive?: boolean;
}

/** A non-2xx answer. */
export class RuntimeApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reason?: string;
  readonly messageKey?: string;

  constructor(status: number, code: string, message: string, reason?: string, messageKey?: string) {
    super(message);
    this.name = 'RuntimeApiError';
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.messageKey = messageKey;
  }
}

/** base64url of the principal's JSON, as the runtime reads the principal header. */
export function encodePrincipal(principal: Principal): string {
  const bytes = new TextEncoder().encode(JSON.stringify(principal));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function errorOf(response: Response): Promise<RuntimeApiError> {
  let reason: string | undefined;
  let messageKey: string | undefined;
  let code = `HTTP_${response.status}`;
  let message = response.statusText || code;
  try {
    const body = (await response.json()) as Partial<ErrorBody>;
    if (body.error && typeof body.error.code === 'string') {
      code = body.error.code;
      if (typeof body.error.reason === 'string') reason = body.error.reason;
      if (typeof body.error.messageKey === 'string') messageKey = body.error.messageKey;
      message = typeof body.error.message === 'string' ? body.error.message : code;
    }
  } catch {
    // Not an ErrorBody: keep the status.
  }
  return new RuntimeApiError(response.status, code, message, reason, messageKey);
}

/**
 * The frames of an open stream operation, parsed, until the stream ends or
 * the loop is left (which closes it). To go on after a lost connection, call
 * the operation again with `afterSeq` set to the last fully applied `seq`.
 * A classroom chat stream can end normally before playback finishes. Do not
 * automatically reconnect on EOF. See ClassroomChatStreamFrame.
 */
export async function* readFrames<Frame>(response: Response): AsyncGenerator<Frame, void, void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      text += decoder.decode(value, { stream: true });
      const parts = text.split('\n\n');
      text = parts.pop()!;
      for (const part of parts) {
        const data = part
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice('data: '.length));
        // A part without data is a heartbeat comment.
        if (data.length > 0) yield JSON.parse(data.join('\n')) as Frame;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

type AnyInput = Record<string, unknown> & { idempotencyKey?: string; body?: unknown };

/**
 * The URL of an operation with its path and query parameters, for a caller
 * that opens it without {@link createRuntimeClient}, such as an `EventSource`.
 */
export function operationUrl(
  baseUrl: string,
  operationId: OperationId,
  input: object = {},
): string {
  const operation: OperationInfo = OPERATIONS[operationId];
  const values = input as Record<string, unknown>;
  const path = operation.path.replace(/\{(\w+)\}/g, (_, name: string) =>
    encodeURIComponent(String(values[name])),
  );
  const query = new URLSearchParams();
  for (const name of operation.query) {
    if (values[name] !== undefined) query.set(name, String(values[name]));
  }
  const search = query.toString();
  // Appended, not resolved: a base URL with a path prefix keeps it.
  return baseUrl.replace(/\/+$/, '') + path + (search && `?${search}`);
}

/**
 * A client with one method per operation. JSON operations answer their
 * parsed body and throw {@link RuntimeApiError} for any other status; the
 * others answer the open `Response`, whose body is the file or the SSE stream
 * ({@link readFrames}).
 */
export function createRuntimeClient(options: RuntimeClientOptions): RuntimeClient {
  const doFetch = options.fetch ?? fetch;
  const call = async (operationId: OperationId, input: AnyInput, request: RequestOptions) => {
    const operation: OperationInfo = OPERATIONS[operationId];
    const headers: Record<string, string> = {};
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    if (options.principal) headers[PRINCIPAL_HEADER] = encodePrincipal(options.principal);
    if (operation.command) headers[IDEMPOTENCY_KEY_HEADER] = String(input.idempotencyKey);
    if (operation.answer === 'sse') headers.accept = 'text/event-stream';
    let body: BodyInit | undefined;
    if (operation.method === 'POST' || operation.json) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(input.body ?? {});
    } else if (operation.method === 'PUT') {
      headers['content-type'] = 'application/octet-stream';
      body = input.body as BodyInit;
    }
    const response = await doFetch(operationUrl(options.baseUrl, operationId, input), {
      method: operation.method,
      headers,
      body,
      signal: request.signal,
      ...(request.keepalive ? { keepalive: true } : {}),
    });
    if (!response.ok) throw await errorOf(response);
    if (operation.answer !== 'json') return response;
    return options.readJson ? options.readJson(response) : (response.json() as Promise<unknown>);
  };
  const client: Record<string, unknown> = {};
  for (const operationId of Object.keys(OPERATIONS) as OperationId[]) {
    client[operationId] = (input: AnyInput = {}, request: RequestOptions = {}) =>
      call(operationId, input, request);
  }
  return client as unknown as RuntimeClient;
}
