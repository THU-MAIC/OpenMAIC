/** Between Node's HTTP messages and the standard `Request` and `Response`. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { RuntimeRawHandler } from '@/runtime/extensions';
import { isTrustedProxyIdentity } from '@/lib/server/client-identity';

export function webHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const one of Array.isArray(value) ? value : [value]) {
      if (one !== undefined) headers.append(name, one);
    }
  }
  return headers;
}

/** Drop a header as if it had not been sent, also for code that reads the raw ones. */
export function stripHeader(req: IncomingMessage, name: string): void {
  const raw: string[] = [];
  for (let at = 0; at < req.rawHeaders.length; at += 2) {
    if (req.rawHeaders[at]!.toLowerCase() !== name) raw.push(...req.rawHeaders.slice(at, at + 2));
  }
  // First: Node reads `headers` from these when it is asked for them.
  req.rawHeaders = raw;
  delete req.headers[name];
}

/**
 * The address the client asked for: the `Host` it named, or what a trusted
 * proxy (`TRUST_PROXY_HEADERS`) says it named. Undefined for a request that
 * names none a site can have.
 */
export function requestUrl(req: IncomingMessage): string | undefined {
  const forwarded = (name: string) =>
    isTrustedProxyIdentity()
      ? String(req.headers[name] ?? '')
          .split(',', 1)[0]!
          .trim()
          .toLowerCase()
      : '';
  const host = forwarded('x-forwarded-host') || req.headers.host || 'localhost';
  const encrypted = 'encrypted' in req.socket && req.socket.encrypted === true;
  const protocol = /^https?$/.exec(forwarded('x-forwarded-proto'))?.[0];
  // Joined, not resolved: a target such as `//other/` or `http://other/` must not name the host.
  if (!/^[\w.:[\]-]+$/.test(host) || !req.url?.startsWith('/')) return undefined;
  const url = `${protocol ?? (encrypted ? 'https' : 'http')}://${host}${req.url}`;
  return URL.canParse(url) ? url : undefined;
}

const UPLOAD_IDLE_MS = 60_000;

// Only while waiting for input. Closing the request interrupts a pending read
// even if the peer sent headers and never sent the first byte.
export function uploadDeadline(req: IncomingMessage, ms = UPLOAD_IDLE_MS) {
  return setTimeout(() => req.destroy(), ms).unref();
}

/**
 * The request's body, read from the connection only as it is asked for: one
 * nobody reads is left to Node, and a large upload never collects here.
 */
export function webBody(req: IncomingMessage, idleMs = UPLOAD_IDLE_MS): ReadableStream<Uint8Array> {
  let deadline: NodeJS.Timeout | undefined;
  let chunks: AsyncIterator<Buffer> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        chunks ??= req.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer>;
        if (idleMs) deadline = uploadDeadline(req, idleMs);
        try {
          const { done, value } = await chunks.next();
          if (done) controller.close();
          else controller.enqueue(new Uint8Array(value));
        } finally {
          clearTimeout(deadline);
        }
      },
      async cancel(reason) {
        clearTimeout(deadline);
        if (reason instanceof DOMException && reason.name === 'TimeoutError') req.destroy();
        await chunks?.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/** Belong to one connection (RFC 9110, 7.6.1): this one's are Node's to set. */
export const CONNECTION_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade'];

/** Set an answer's status and headers, except those of the connection it came over. */
export function setAnswer(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Headers,
): void {
  res.statusCode = status;
  for (const [name, value] of headers) {
    if (name !== 'set-cookie' && !CONNECTION_HEADERS.includes(name)) res.setHeader(name, value);
  }
  const cookies = headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies);
  // The rest of a body nobody will read is still on its way: this connection
  // cannot serve another request.
  if (req.readableDidRead && !req.complete) res.setHeader('connection', 'close');
}

/** Send a response, reading its body only as fast as the client takes it. */
export async function sendResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
  headers = response.headers,
): Promise<void> {
  setAnswer(req, res, response.status, headers);
  if (!response.body || req.method === 'HEAD') {
    await response.body?.cancel();
    res.end();
    return;
  }
  if (!headers.has('content-length')) {
    // A stream may be silent for longer than any idle timeout, and its client
    // learns that it is open before the first piece.
    req.socket.setTimeout(0);
    res.flushHeaders();
  }
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res);
}

/**
 * A route that answers while its request is still arriving, on the connection
 * itself: nothing in between waits for the body or collects it.
 */
export function rawHandlerOf(
  handler: (
    request: Request,
    params: Readonly<Record<string, string>>,
  ) => Response | Promise<Response>,
  tunnel = false,
): RuntimeRawHandler {
  return async (req, res, params) => {
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    const request = new Request(requestUrl(req)!, {
      method: req.method,
      headers: webHeaders(req),
      body: webBody(req, tunnel ? 0 : undefined),
      duplex: 'half',
      signal: gone.signal,
    } as RequestInit);
    await sendResponse(req, res, await handler(request, params));
  };
}
