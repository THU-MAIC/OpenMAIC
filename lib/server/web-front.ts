/**
 * What the web server does with a request before Next sees it, as long as Next
 * serves the pages: the gate (`runtime/server/gate.ts`), with the host's
 * `host/proxy.ts` first. A page then goes on to Next. `/api/*` and the pages an
 * account provider sends the browser back to belong to the Runtime: they are
 * passed on as they arrive, in both directions, with the service key.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

import { hostProxy } from '@/host/proxy';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import type en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import type { HostProxy } from '@/lib/host/types';
import { apiError } from '@/lib/server/api-response';
import { applyFrameSecurityHeaders } from '@/lib/server/frame-security';
import { jsonResponse, runWithRequestHeaders } from '@/lib/server/http';
import {
  runtimeEndpoint,
  WEB_HOST_HEADER,
  WEB_KEY_HEADER,
} from '@/lib/server/runtime-forward/endpoint';
import { requestLocale, signInPage } from '@/lib/server/sign-in-page';
import { passGate, type GateResult } from '@/runtime/server/gate';
import {
  CONNECTION_HEADERS,
  requestUrl,
  sendResponse,
  setAnswer,
  webHeaders,
} from '@/runtime/server/node-web';
import { SERVICE_KEY_ENV } from '@/runtime/server/service-key';

const log = createLogger('WebServer');

/** Files anyone may have, as they are. */
const PUBLIC_FILES = /^\/(?:_next\/static|_next\/image|favicon\.ico|logos\/)/;
const RUNTIME_PATHS = /^\/(?:api(?:\/|$)|auth\/callback$|oauth\/[^/]+\/callback$)/;

/** One from Next would be an empty page here, not the way past the checks it looks like. */
export const checkedHostProxy: HostProxy = async (request) => {
  const answer = await hostProxy(request);
  if (
    answer instanceof Response &&
    (answer.headers.has('x-middleware-next') || answer.headers.has('x-middleware-rewrite'))
  ) {
    throw new Error(
      'hostProxy must return a HostProxyContinue object rather than NextResponse.next() or NextResponse.rewrite()',
    );
  }
  return answer;
};

/** What the browser shows when a provider sends it back and nobody is there to finish. */
async function unfinishedSignIn(pathname: string, headers: Headers): Promise<Response> {
  const locale = requestLocale({ headers });
  const { errors, settings } = (await loadLocaleResource(locale)) as typeof en;
  const id = pathname.split('/')[2];
  const plan = TOKEN_PLAN_PRESETS.find((preset) => preset.account && preset.id === id);
  const page = signInPage({
    locale,
    ok: false,
    title: plan
      ? settings.planAccount.notConnected.replace('{{name}}', () => plan.name)
      : settings.chatgptPlan.callbackFailed,
    message: errors.RUNTIME_UNAVAILABLE,
  });
  return new Response(page.body, { status: 503, headers: page.headers });
}

async function unavailable(pathname: string, headers: Headers): Promise<Response> {
  const message = 'The Runtime is not available right now. Try again in a moment.';
  const response = pathname.startsWith('/api/v1/')
    ? jsonResponse({ error: { code: 'RUNTIME_UNAVAILABLE', message } }, { status: 503 })
    : pathname.startsWith('/api')
      ? apiError('RUNTIME_UNAVAILABLE', 503, message)
      : await unfinishedSignIn(pathname, headers);
  response.headers.set('retry-after', '5');
  response.headers.set('cache-control', 'no-store');
  return response;
}

/** The Runtime's answer once its headers are here; its body is still on its way. */
function askRuntime(
  req: IncomingMessage,
  res: ServerResponse,
  headers: Headers,
): Promise<IncomingMessage> {
  const { url, serviceKey } = runtimeEndpoint();
  const sent = new Headers(headers);
  for (const name of [...CONNECTION_HEADERS, 'expect', 'host', WEB_HOST_HEADER]) sent.delete(name);
  sent.set(WEB_KEY_HEADER, serviceKey);
  if (req.headers.host) sent.set(WEB_HOST_HEADER, req.headers.host);
  if (req.headers['transfer-encoding']) sent.set('transfer-encoding', 'chunked');
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const { request } = target.protocol === 'https:' ? https : http;
    const asked = request(target, {
      method: req.method,
      path: target.pathname.replace(/\/$/, '') + req.url,
      headers: Object.fromEntries(sent),
    });
    // After its answer has begun, that says how the request ended.
    asked.once('response', resolve).on('error', reject);
    res.once('close', () => asked.destroy());
    // The body may stay open for as long as the answer does.
    asked.flushHeaders();
    req.pipe(asked);
  });
}

/** The answer of a Runtime that did not take the key, not of one of its routes. */
const isKeyRefused = ({ statusCode, headers }: IncomingMessage) =>
  statusCode === 401 && headers['www-authenticate'] === 'Bearer';

/** Passes a request that is through the gate on to the Runtime, and its answer back. */
export async function forwardToRuntime(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  gate: Pick<GateResult, 'headers' | 'decorate'>,
): Promise<void> {
  let answer: IncomingMessage | undefined;
  try {
    answer = await askRuntime(req, res, gate.headers);
    if (isKeyRefused(answer)) {
      log.error(
        `The Runtime refused this server's credentials: ${SERVICE_KEY_ENV} must be the same on both`,
      );
      answer.destroy();
      answer = undefined;
    }
  } catch (error) {
    if (res.destroyed) return;
    log.warn(`${req.method} ${pathname}: the Runtime is unreachable:`, error);
  }
  if (!answer) {
    const response = await unavailable(pathname, gate.headers);
    gate.decorate(response.headers);
    return sendResponse(req, res, response);
  }
  const headers = webHeaders(answer);
  gate.decorate(headers);
  setAnswer(req, res, answer.statusCode!, headers);
  // A stream may be silent for longer than any idle timeout.
  req.socket.setTimeout(0);
  res.flushHeaders();
  await pipeline(answer, res);
}

async function serve(req: IncomingMessage, res: ServerResponse, toNext: () => void): Promise<void> {
  const url = requestUrl(req);
  const { method = 'GET' } = req;
  // `Request` has no such methods.
  if (!url || method === 'TRACE' || method === 'CONNECT') {
    return sendResponse(req, res, new Response('Bad request', { status: 400 }));
  }
  const { pathname } = new URL(url);
  if (PUBLIC_FILES.test(pathname)) return toNext();
  const gate = await passGate(
    new Request(url, { method, headers: webHeaders(req) }),
    checkedHostProxy,
  );
  if (gate.response) {
    const headers = new Headers(gate.response.headers);
    applyFrameSecurityHeaders(headers);
    gate.decorate(headers);
    return sendResponse(req, res, gate.response, headers);
  }
  if (RUNTIME_PATHS.test(pathname)) return forwardToRuntime(req, res, pathname, gate);
  const added = new Headers();
  gate.decorate(added);
  res.setHeaders(added);
  req.headers = Object.fromEntries(gate.headers);
  runWithRequestHeaders(gate.headers, toNext);
}

/** {@link serve}, whatever happens to the request. */
export async function webFront(
  req: IncomingMessage,
  res: ServerResponse,
  toNext: () => void,
): Promise<void> {
  try {
    await serve(req, res, toNext);
  } catch (error) {
    // The caller went away, or the Runtime in the middle of its answer.
    if (res.destroyed) return;
    log.error(`${req.method} ${req.url?.split('?', 1)[0]} failed:`, error);
    if (res.headersSent) return void res.destroy();
    await sendResponse(req, res, new Response('Internal Server Error', { status: 500 })).catch(() =>
      res.destroy(),
    );
  }
}

/** Called once the server's configuration is checked and its host registered. */
export async function serveBrowsers(): Promise<void> {
  // Loading it takes the requests of every server in this process.
  const { setWebFront } = await import('@/launcher/web-front.mjs');
  setWebFront(webFront);
}
