/**
 * The listener that serves browsers: every
 * request passes the gate (`./gate.ts`), then goes to the host's routes, the
 * contract's operations, core's own routes (`runtime/routes/`) or the web app's
 * files.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { PRINCIPAL_HEADER } from '@/runtime/contract';
import type {
  RuntimeHttpHandler,
  RuntimeHttpRoute,
  RuntimeRawHandler,
  RuntimeWebExtensions,
} from '@/runtime/extensions';
import { coreRoutes } from '@/runtime/routes';
import { MAX_EXTRACT_DOCUMENT_FILE_SIZE_BYTES } from '@/lib/constants/generation';
import { capBodyStream } from '@/lib/server/capped-stream';
import { apiError } from '@/lib/server/api-response';
import { createLogger } from '@/lib/logger';
import { applyFrameSecurityHeaders } from '@/lib/server/frame-security';
import { healthReport, isDatabaseReady } from '@/lib/server/health';
import { getUrl, jsonResponse, runWithRequestHeaders } from '@/lib/server/http';
import { answerBrowserRequest } from '@/lib/server/runtime-forward/browser-request';

import type { Authenticator } from './auth';
import { credentialMatches, readBearer } from './credentials';
import { passGate, type GateResult } from './gate';
import type { HandlerTable } from './handler';
import type { ListenerFactory } from './http';
import { answerError, createInProcessRuntime } from './in-process';
import {
  rawHandlerOf,
  requestUrl,
  sendResponse,
  stripHeader,
  webBody,
  webHeaders,
} from './node-web';
import { compilePath, matchPath } from './router';
import { createStaticSite } from './static-site';

const log = createLogger('Runtime');

const NO_STORE = { headers: { 'cache-control': 'no-store' } };

export interface GatewayOptions {
  readonly recordingReadMs?: number;
  readonly uploadIdleMs?: number;
  readonly authenticator: Authenticator;
  readonly handlers: HandlerTable;
  readonly extensions: RuntimeWebExtensions;
  /**
   * Set where anyone can reach the listener: no request can name its own
   * principal, and the service key, when there is one, is refused.
   */
  readonly publicMode?: { readonly serviceKey: string | undefined };
}

const ready = async () => {
  const ok = await isDatabaseReady();
  return jsonResponse(
    { success: ok, status: ok ? 'ready' : 'unavailable' },
    { status: ok ? 200 : 503, ...NO_STORE },
  );
};

const READY_ROUTE: RuntimeHttpRoute = {
  method: 'GET',
  pattern: '/api/health/ready',
  handler: ready,
};

interface CompiledRoute {
  readonly method: string;
  readonly path: ReturnType<typeof compilePath>;
  readonly handler?: RuntimeHttpHandler;
  readonly rawHandler?: RuntimeRawHandler;
}

const compile = (routes: readonly RuntimeHttpRoute[]): CompiledRoute[] =>
  routes.map(({ method, pattern, handler, rawHandler }) => ({
    method: method.toUpperCase(),
    path: compilePath(pattern),
    handler,
    rawHandler,
  }));

/** A `GET` route answers `HEAD` too; its body is not sent. */
const takes = (route: CompiledRoute, method: string) =>
  route.method === method || (route.method === 'GET' && method === 'HEAD');

function firstMatch(
  routes: readonly CompiledRoute[],
  kind: 'handler' | 'rawHandler',
  method: string,
  pathname: string,
  from = 0,
) {
  for (let index = from; index < routes.length; index += 1) {
    const route = routes[index]!;
    const params =
      route[kind] && takes(route, method) ? matchPath(route.path, pathname) : undefined;
    if (params) return { index, route, params };
  }
  return undefined;
}

type Route = (request: Request) => Promise<Response>;

/** Asks the routes in order; `next()` goes on after the one that calls it, and `last` ends it. */
function chain(routes: readonly CompiledRoute[], last: Route): Route {
  const answer = async (request: Request, from: number): Promise<Response> => {
    const found = firstMatch(routes, 'handler', request.method, getUrl(request).pathname, from);
    if (!found) return last(request);
    return found.route.handler!(request, found.params, (changed = request) =>
      answer(changed, found.index + 1),
    );
  };
  return (request) => answer(request, 0);
}

// Contract operations enforce their own limits after admission. Direct readers
// parse JSON or multipart here, with room for the PDF form fields and boundary.
async function boundedRequest(request: Request, answer: Route): Promise<Response> {
  if (!request.body) return answer(request);
  const pathname = getUrl(request).pathname;
  const limit =
    pathname === '/api/access-code/verify'
      ? 16 * 1024
      : pathname === '/api/parse-pdf'
        ? MAX_EXTRACT_DOCUMENT_FILE_SIZE_BYTES + 1024 * 1024
        : 200 * 1024 * 1024;
  const tooLarge = () => apiError('INVALID_REQUEST', 413, 'Request body too large');
  if (Number(request.headers.get('content-length')) > limit) return tooLarge();
  const capped = capBodyStream(request.body, limit);
  try {
    const response = await answer(
      new Request(request, { body: capped.stream, duplex: 'half' } as RequestInit),
    );
    // Some parsers translate every read failure into a malformed-body response.
    return capped.exceeded() ? tooLarge() : response;
  } catch (error) {
    if (capped.exceeded()) return tooLarge();
    throw error;
  }
}

export function createGateway(options: GatewayOptions): ListenerFactory {
  const { extensions, publicMode } = options;
  const site = createStaticSite(extensions);
  const hostRoutes = compile(extensions.httpRoutes ?? []);
  const siteRoutes: RuntimeHttpRoute[] = [
    {
      method: 'GET',
      pattern: '/api/health',
      handler: async () => jsonResponse({ success: true, ...(await healthReport()) }, NO_STORE),
    },
    READY_ROUTE,
    {
      method: 'GET',
      pattern: '/api/bootstrap',
      handler: async (request) =>
        jsonResponse((await extensions.renderBootstrap?.(request)) ?? null, NO_STORE),
    },
  ];

  return (streams, stopping) => {
    const runtime = createInProcessRuntime(options, streams, stopping);
    const ownRoutes = compile([
      ...siteRoutes,
      ...coreRoutes.map(({ method, pattern, handler, duplex }) => {
        const answer = (request: Request, params: Readonly<Record<string, string>>) =>
          handler(request, params, runtime.call);
        return {
          method,
          pattern,
          handler: answer,
          ...(duplex && {
            rawHandler: rawHandlerOf(answer, pattern === '/api/sandbox/preview/tunnel'),
          }),
        };
      }),
    ]);
    const afterCore: Route = async (request) => {
      const { pathname } = getUrl(request);
      const allow = ownRoutes.filter(({ path }) => matchPath(path, pathname));
      if (allow.length) {
        return jsonResponse(
          { success: false, errorCode: 'INVALID_REQUEST', error: 'Method not allowed' },
          {
            status: 405,
            headers: { ...NO_STORE.headers, allow: allow.map(({ method }) => method).join(', ') },
          },
        );
      }
      return pathname === '/api' || pathname.startsWith('/api/')
        ? jsonResponse(
            { success: false, errorCode: 'INVALID_REQUEST', error: 'Not found' },
            { status: 404, ...NO_STORE },
          )
        : site(request);
    };
    const core = chain(ownRoutes, afterCore);
    const upstream: Route = async (request) => {
      const { pathname } = getUrl(request);
      if (pathname.startsWith('/api/v1/')) return answerBrowserRequest(request, runtime.call);
      if (pathname.startsWith('/v1/')) return runtime.answer(request);
      return boundedRequest(request, core);
    };
    const route = chain(hostRoutes, upstream);
    /** The host's first; one of core's own only where the host has no route in its place. */
    const rawRoute = (method: string, pathname: string) =>
      firstMatch(hostRoutes, 'rawHandler', method, pathname) ??
      (firstMatch(hostRoutes, 'handler', method, pathname)
        ? undefined
        : firstMatch(ownRoutes, 'rawHandler', method, pathname));

    const handle = async (req: IncomingMessage, res: ServerResponse, signal: AbortSignal) => {
      const method = req.method ?? 'GET';
      const url = requestUrl(req);
      // `Request` has no such methods.
      if (!url || method === 'TRACE' || method === 'CONNECT') {
        return sendResponse(req, res, new Response('Bad request', { status: 400 }));
      }
      if (publicMode) {
        stripHeader(req, PRINCIPAL_HEADER);
        const { serviceKey } = publicMode;
        if (serviceKey && credentialMatches(readBearer(req.headers.authorization), serviceKey)) {
          const error = { code: 'UNAUTHENTICATED', message: 'Authentication required' } as const;
          return sendResponse(req, res, answerError(401, error));
        }
      }
      const incoming = new Request(url, { method, headers: webHeaders(req), signal });
      const gate = await passGate(incoming, extensions.requestGate);
      await runWithRequestHeaders(gate.headers, async () => {
        if (!gate.response) {
          const raw = rawRoute(method, getUrl(incoming).pathname);
          if (raw) return answerRaw(req, res, gate, raw.route.rawHandler!, raw.params);
        }
        const response =
          gate.response ??
          (await route(
            new Request(url, {
              method,
              headers: gate.headers,
              signal,
              ...(method === 'GET' || method === 'HEAD'
                ? {}
                : { body: webBody(req, options.uploadIdleMs), duplex: 'half' }),
            } as RequestInit),
          ));
        const headers = new Headers(response.headers);
        const { pathname } = getUrl(incoming);
        if (
          (pathname.startsWith('/api/') || pathname.startsWith('/v1/')) &&
          !headers.has('cache-control')
        ) {
          headers.set('cache-control', 'private, no-store');
        }
        applyFrameSecurityHeaders(headers);
        gate.decorate(headers);
        await sendResponse(req, res, response, headers);
      });
    };

    return async (req, res) => {
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      try {
        await handle(req, res, abort.signal);
      } catch (error) {
        // The caller went away: nobody is left to answer.
        if (abort.signal.aborted) return void res.destroy();
        log.error(`${req.method} ${req.url?.split('?', 1)[0]} failed:`, error);
        if (res.headersSent) return void res.destroy();
        const failure = { code: 'INTERNAL_ERROR', message: 'Internal error' } as const;
        await sendResponse(req, res, answerError(500, failure)).catch(() => res.destroy());
      }
    };
  };
}

async function answerRaw(
  req: IncomingMessage,
  res: ServerResponse,
  gate: GateResult,
  handler: RuntimeRawHandler,
  params: Readonly<Record<string, string>>,
): Promise<void> {
  req.headers = Object.fromEntries(gate.headers);
  const added = new Headers();
  gate.decorate(added);
  res.setHeaders(added);
  await handler(req, res, params);
}

/** The listener of a process that only runs the workers: what a container's probes ask. */
export function createHealthListener(): ListenerFactory {
  const routes = compile([
    {
      method: 'GET',
      pattern: '/api/health',
      handler: async () => jsonResponse({ success: true, status: 'ok' }, NO_STORE),
    },
    READY_ROUTE,
  ]);
  const route = chain(routes, async () => new Response('Not found', { status: 404 }));
  return () => async (req, res) => {
    try {
      const url = requestUrl(req);
      const request = url && new Request(url, { method: req.method === 'HEAD' ? 'HEAD' : 'GET' });
      const isRead = req.method === 'GET' || req.method === 'HEAD';
      const answer =
        request && isRead ? await route(request) : new Response('Not found', { status: 404 });
      await sendResponse(req, res, answer);
    } catch (error) {
      if (!res.destroyed) log.error('A health request failed:', error);
      res.destroy();
    }
  };
}
