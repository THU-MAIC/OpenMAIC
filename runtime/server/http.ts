/**
 * The HTTP transport: a Node `http` server that authenticates every request,
 * routes it by the contract's operation table and hands it to a handler.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ErrorBody } from '@/runtime/contract';
import type { RuntimeCredentials } from '@/runtime/extensions';
import { createLogger } from '@/lib/logger';

import { authenticate, type Authenticator } from './auth';
import { readBearer } from './credentials';
import type { HandlerTable, OperationHandler, RuntimeRequestContext } from './handler';
import { matchRoute } from './router';

const log = createLogger('Runtime');

function headersOf(req: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    // A repeated credential or principal header is ambiguous: treat it as absent.
    headers[name] = Array.isArray(value) ? undefined : value;
  }
  return headers;
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, string>,
) {
  send(res, status, { error: { code, message } } satisfies ErrorBody, extra);
}

export interface RuntimeHttpOptions {
  readonly authenticator: Authenticator;
  readonly handlers: HandlerTable;
}

export function createRuntimeRequestListener({ authenticator, handlers }: RuntimeHttpOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const abort = new AbortController();
    res.once('close', () => abort.abort());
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
      const context: RuntimeRequestContext = {
        caller: auth.caller,
        params: route.params,
        query: url.searchParams,
        headers,
        signal: abort.signal,
      };
      const result = await handler(context);
      send(res, result.status, result.body);
    } catch (error) {
      log.error(`${req.method} ${req.url} failed:`, error);
      if (res.headersSent) {
        res.destroy();
      } else {
        sendError(res, 500, 'INTERNAL_ERROR', 'Internal error');
      }
    }
  };
}

/** Listen and resolve once bound; rejects when the address cannot be bound. */
export function listen(
  options: RuntimeHttpOptions,
  host: string,
  port: number,
): Promise<{ server: Server; address: AddressInfo }> {
  const listener = createRuntimeRequestListener(options);
  const server = createServer((req, res) => void listener(req, res));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.off('error', reject);
      resolve({ server, address: server.address() as AddressInfo });
    });
  });
}
