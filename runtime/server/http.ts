/**
 * The HTTP transport: a Node `http` server that tells a preview from the API by
 * the Host header, before anything else. It authenticates every request for the
 * API, routes it by the contract's operation table and hands it to a handler.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  operations,
  PRINCIPAL_HEADER,
  type ErrorBody,
  type OperationDefinition,
} from '@/runtime/contract';
import type { RuntimeCredentials } from '@/runtime/extensions';
import { createLogger } from '@/lib/logger';

import { authenticate, type Authenticator } from './auth';
import { readBearer } from './credentials';
import type { ErrorResult, HandlerTable, OperationHandler, RuntimeRequestContext } from './handler';
import {
  previewHost,
  refusePreview,
  refuseUpgrade,
  servePreview,
  upgradePreview,
  type PreviewService,
} from './preview';
import { readBody, readCursor, readIdempotencyKey, readQuery } from './request';
import { matchRoute } from './router';
import { sendSse } from './sse';

const log = createLogger('Runtime');

function headersOf(req: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    // A repeated credential or principal header is ambiguous: treat it as absent.
    headers[name] = Array.isArray(value) ? undefined : value;
  }
  return headers;
}

/** The headers a handler sees: without what authenticated the request. */
function withoutCredentials(headers: Record<string, string | undefined>) {
  const {
    authorization: _authorization,
    'proxy-authorization': _proxyAuthorization,
    [PRINCIPAL_HEADER]: _principal,
    ...rest
  } = headers;
  return rest;
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: ErrorResult['headers'] = {},
) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    // First: a host's refusal may add headers, not replace these.
    ...extra,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: ErrorResult['headers'],
) {
  send(res, status, { error: { code, message } } satisfies ErrorBody, extra);
}

function sendRefusal(res: ServerResponse, { status, error, headers }: ErrorResult) {
  const { code, message, reason } = error;
  send(res, status, { error: { code, message, reason } } satisfies ErrorBody, headers);
}

export interface RuntimeHttpOptions {
  readonly authenticator: Authenticator;
  readonly handlers: HandlerTable;
  /** Serves the previews; without it there are none. */
  readonly previews?: PreviewService;
}

/** `streams` holds the open streams and previews: aborting one ends it. */
export function createRuntimeRequestListener(
  { authenticator, handlers, previews }: RuntimeHttpOptions,
  streams = new Set<AbortController>(),
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const abort = new AbortController();
    const { signal } = abort;
    res.once('close', () => {
      streams.delete(abort);
      abort.abort();
    });
    const preview = previews && previewHost(req);
    if (preview === 'invalid') return refusePreview(res);
    if (previews && preview) {
      streams.add(abort);
      return servePreview(previews, req, res, signal);
    }
    try {
      const headers = headersOf(req);
      const credentials: RuntimeCredentials = {
        bearer: readBearer(headers.authorization),
        headers,
      };
      // Before routing, so an unauthenticated caller learns nothing, not even
      // which paths exist.
      const auth = await authenticate(authenticator, credentials);
      if (!auth.ok) {
        log.debug(`Refused ${req.method} ${req.url}: ${auth.reason}`);
        sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required', {
          'www-authenticate': 'Bearer',
        });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://runtime.invalid');
      const route = matchRoute(req.method ?? 'GET', url.pathname);
      if (route.kind === 'not-found') {
        sendError(res, 404, 'NOT_FOUND', 'Not found');
        return;
      }
      if (route.kind === 'method-not-allowed') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', {
          allow: route.allow.join(', '),
        });
        return;
      }
      const handler = handlers[route.operationId] as OperationHandler<typeof route.operationId>;
      if (!handler) {
        sendError(res, 501, 'NOT_IMPLEMENTED', 'This runtime does not serve this operation yet');
        return;
      }
      const operation: OperationDefinition = operations[route.operationId];
      const key = readIdempotencyKey(headers, operation);
      if ('refusal' in key) return sendRefusal(res, key.refusal);
      const cursor = readCursor(headers, url.searchParams, operation);
      if ('refusal' in cursor) return sendRefusal(res, cursor.refusal);
      const query = readQuery(url.searchParams, operation);
      if ('refusal' in query) return sendRefusal(res, query.refusal);
      const body = await readBody(req, operation);
      if ('refusal' in body) return sendRefusal(res, body.refusal);
      const result = await handler({
        caller: auth.caller,
        params: route.params,
        body: body.value,
        query: query.value,
        idempotencyKey: key.value,
        afterSeq: cursor.value,
        headers: withoutCredentials(headers),
        signal,
      } as RuntimeRequestContext<typeof route.operationId>);
      if (result.kind === 'error') return sendRefusal(res, result);
      if (result.kind === 'json') return send(res, result.status, result.body);
      streams.add(abort);
      await sendSse(res, result.frames, signal);
    } catch (error) {
      // The caller went away: nobody is left to answer.
      if (signal.aborted) return void res.destroy();
      log.error(`${req.method} ${req.url} failed:`, error);
      if (res.headersSent) {
        res.destroy();
      } else {
        sendError(res, 500, 'INTERNAL_ERROR', 'Internal error');
      }
    }
  };
}

/**
 * How long a stopping listener lets open answers finish: as long as the web
 * server lets open requests finish, whose forwarded commands these are. A
 * process that has drained earlier exits earlier.
 */
const CLOSE_GRACE_MS = 10_000;

/**
 * Node's default is 16 KiB for a browser's whole request. The web server
 * forwards a start with the browser's headers and adds its key and principal.
 */
const MAX_HEADER_BYTES = 32 * 1024;

/** The port of a deployment with previews is reachable by anyone, through its proxy. */
const HEADERS_TIMEOUT_MS = 15_000;

/**
 * Stop listening: the open streams end (their clients see the end of the
 * stream and reconnect with their cursor), so do the previews, other answers get a moment to
 * finish, and what is left is cut.
 */
function closeListener(server: Server, streams: ReadonlySet<AbortController>): Promise<void> {
  return new Promise((resolve) => {
    const cut = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
    server.close(() => {
      clearTimeout(cut);
      resolve();
    });
    for (const stream of streams) stream.abort();
    server.closeIdleConnections();
  });
}

export interface RuntimeListener {
  readonly server: Server;
  readonly address: AddressInfo;
  close(): Promise<void>;
}

/** Listen and resolve once bound; rejects when the address cannot be bound. */
export function listen(
  options: RuntimeHttpOptions,
  host: string,
  port: number,
): Promise<RuntimeListener> {
  const streams = new Set<AbortController>();
  const listener = createRuntimeRequestListener(options, streams);
  const server = createServer(
    {
      maxHeaderSize: MAX_HEADER_BYTES,
      headersTimeout: HEADERS_TIMEOUT_MS,
      // Only previews have WebSockets. The API ignores an offer to upgrade, which some
      // clients make with every request (`h2c`), and answers the request. Node ignores
      // this option before 24.9: there such a request gets the refusal below.
      shouldUpgradeCallback: (req) => !!options.previews && previewHost(req) !== undefined,
    },
    (req, res) => void listener(req, res),
  );
  server.on('upgrade', (req, socket, head) => {
    // The client can reset at any time. Unhandled, that ends the process.
    socket.on('error', () => socket.destroy());
    const { previews } = options;
    if (!server.listening || !previews || previewHost(req) !== 'preview')
      return refuseUpgrade(socket);
    const abort = new AbortController();
    streams.add(abort);
    socket.once('close', () => {
      streams.delete(abort);
      abort.abort();
    });
    void upgradePreview(previews, req, socket, head, abort.signal);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.off('error', reject);
      resolve({
        server,
        address: server.address() as AddressInfo,
        close: () => closeListener(server, streams),
      });
    });
  });
}
