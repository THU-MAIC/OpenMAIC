/**
 * The previews of sandbox projects: each has an origin of its own, told apart by the Host
 * header, on the port of the API. Nothing here reaches the API, and no provider
 * credential, database or model detail reaches a preview.
 */
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { pipeline, type Duplex } from 'node:stream';

import { SandboxError } from '@/lib/sandbox/errors';
import {
  previewAuthorizationCookies,
  previewContentDisposition,
  validatePreviewTarget,
  type PreviewTarget,
  type PreviewUpstream,
} from '@/lib/sandbox/preview-policy';
import { previewActivityKey, previewConfig } from '@/lib/server/sandbox/preview';
import type { PreviewConnection } from '@/lib/server/sandbox/preview-connection';

import { previewShell } from './preview-shell.mjs';
import { previewAgent } from './preview-transport';

/** What serving a preview asks of the sandbox service (`SandboxService`). */
export interface PreviewService {
  previewTarget(
    ticket: string,
    host: string,
    activity?: boolean,
    document?: boolean,
    bootstrap?: boolean,
  ): Promise<PreviewTarget>;
  openPreviewConnection(
    ticket: string,
    host: string,
    signal: AbortSignal,
  ): Promise<PreviewConnection>;
}

const MAX_BODY = 16 * 1024 * 1024;
const RESOLVE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 120_000;
const RECHECK_MS = 5_000;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const PREVIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.)/i;

/**
 * Whether a request is for a preview. `invalid` is one that is for neither a preview nor
 * the API: a repeated Host, or another spelling of a preview's host.
 */
export function previewHost(req: IncomingMessage): 'preview' | 'invalid' | undefined {
  const [host, ...repeated] = req.headersDistinct.host ?? [];
  if (repeated.length) return 'invalid';
  const id = host && PREVIEW_ID.exec(host)?.[0];
  if (!id) return undefined;
  let expected: URL;
  try {
    expected = new URL(previewConfig().pattern.replace('{id}', id.toLowerCase()));
  } catch {
    // Previews are not configured.
    return undefined;
  }
  if (host === expected.host) return 'preview';
  const name = host.toLowerCase().replace(/:\d*$/, '').replace(/\.+$/, '');
  return name === expected.hostname ? 'invalid' : undefined;
}

class PreviewError extends Error {
  constructor(readonly status: number) {
    super('Preview resolution failed.');
  }
}

/** The preview a request is for. Its Host was checked by {@link previewHost}. */
function siteOf(req: IncomingMessage) {
  const host = req.headers.host!;
  const { protocol } = new URL(previewConfig().pattern.replace('{id}', 'id'));
  return {
    host,
    origin: `${protocol}//${host}`,
    cookieName: protocol === 'https:' ? '__Host-openmaic_preview' : 'openmaic_preview',
  };
}
type Site = ReturnType<typeof siteOf>;

function cookiesOf(req: IncomingMessage) {
  return (req.headers.cookie ?? '')
    .split(';')
    .map((x) => x.trim())
    .filter(Boolean);
}

function token(req: IncomingMessage, { cookieName }: Site) {
  const matches = cookiesOf(req).filter((x) => x.startsWith(cookieName + '='));
  if (matches.length !== 1) throw new Error('Preview authorization required');
  return matches[0].slice(cookieName.length + 1);
}

const isTicket = (ticket: unknown): ticket is string =>
  typeof ticket === 'string' && ticket.length <= 4096 && /^[-_a-zA-Z0-9.]+$/.test(ticket);

// Each request and WebSocket upgrade rechecks the current grant epoch.
// Reusing a recently resolved target would allow writes after revocation.
async function resolve(
  previews: PreviewService,
  ticket: string,
  host: string,
  { activity = false, document = false, bootstrap = false } = {},
): Promise<PreviewTarget> {
  let timer: NodeJS.Timeout | undefined;
  let target: PreviewTarget;
  try {
    target = await Promise.race([
      previews.previewTarget(ticket, host, activity, document, bootstrap),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new PreviewError(503)), RESOLVE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    // Denied/revoked grants remain terminal; infrastructure failures are retryable.
    const status = error instanceof SandboxError ? error.status : 503;
    throw new PreviewError(status >= 500 || status === 429 ? status : 403);
  } finally {
    clearTimeout(timer);
  }
  try {
    if (target.transport === 'document') {
      if (
        !document ||
        (!bootstrap && (!target.html || Buffer.byteLength(target.html) > 1_048_576)) ||
        !Number.isFinite(target.expiresAt) ||
        target.expiresAt <= Date.now()
      )
        throw new Error('Invalid preview document');
    } else validatePreviewTarget(target);
    return target;
  } catch {
    throw new PreviewError(502);
  }
}

/** Ends an open exchange once its preview has ended. */
function watchAuthorization(
  previews: PreviewService,
  ticket: string,
  host: string,
  signal: AbortSignal,
  close: () => void,
) {
  let pending = false;
  const interval = setInterval(async () => {
    if (pending) return;
    pending = true;
    try {
      await resolve(previews, ticket, host);
    } catch {
      if (!signal.aborted) close();
    } finally {
      pending = false;
    }
  }, RECHECK_MS);
  signal.addEventListener('abort', () => clearInterval(interval), { once: true });
}

/** The headers a Connection header names belong to that connection alone. */
function connectionHeaders(connection: string | undefined) {
  return new Set(
    String(connection ?? '')
      .toLowerCase()
      .split(',')
      .map((x) => x.trim()),
  );
}

function headersFor(
  req: IncomingMessage,
  { cookieName }: Site,
  target: PreviewUpstream,
  upgrade = false,
) {
  const headers: http.OutgoingHttpHeaders = {};
  const dynamic = connectionHeaders(req.headers.connection);
  for (const [k, v] of Object.entries(req.headers)) {
    if (
      HOP_BY_HOP.has(k) ||
      dynamic.has(k) ||
      k === 'host' ||
      k === 'cookie' ||
      k === 'origin' ||
      k === 'referer' ||
      k === 'forwarded' ||
      k.startsWith('x-forwarded-') ||
      k.startsWith('x-openmaic-') ||
      k === 'e2b-traffic-access-token' ||
      k === 'x-access-token'
    )
      continue;
    headers[k] = v;
  }
  const cookies = cookiesOf(req).filter((x) => !x.startsWith(cookieName + '='));
  if (cookies.length) headers.cookie = cookies.join('; ');
  const { host, origin } = new URL(target.url);
  headers.host = host;
  if (req.headers.origin) headers.origin = origin;
  if (upgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  }
  if (target.transport === 'native')
    headers['e2b-traffic-access-token'] = target.headers!['e2b-traffic-access-token'];
  return headers;
}

function responseHeaders(incoming: IncomingHttpHeaders, site: Site, target: PreviewUpstream) {
  const headers: http.OutgoingHttpHeaders = {};
  const dynamic = connectionHeaders(incoming.connection);
  for (const [k, v] of Object.entries(incoming)) {
    if (
      HOP_BY_HOP.has(k) ||
      dynamic.has(k) ||
      k === 'e2b-traffic-access-token' ||
      k === 'x-access-token' ||
      k === 'set-cookie' ||
      k === 'location' ||
      k === 'clear-site-data' ||
      k === 'access-control-allow-origin' ||
      k === 'access-control-allow-credentials' ||
      k === 'service-worker-allowed'
    )
      continue;
    headers[k] = v;
  }
  headers['cache-control'] = 'no-store';
  if (incoming['content-disposition'])
    headers['content-disposition'] = previewContentDisposition(
      target.transport,
      incoming['content-type'],
      incoming['content-disposition'],
    );
  headers['referrer-policy'] = 'no-referrer';
  headers['x-content-type-options'] = 'nosniff';
  if (incoming.location) {
    const next = new URL(incoming.location, target.url);
    if (next.origin !== new URL(target.url).origin)
      throw new Error('External preview redirect refused');
    headers.location = site.origin + next.pathname + next.search + next.hash;
  }
  if (incoming['set-cookie'])
    headers['set-cookie'] = incoming['set-cookie']
      .filter((c) => c.split('=', 1)[0].trim() !== site.cookieName)
      .map((c) => c.replace(/;\s*domain=[^;]*/gi, ''));
  return headers;
}

function checkOrigin(req: IncomingMessage, { origin }: Site, upgrade = false) {
  if (
    (upgrade || !['GET', 'HEAD', 'OPTIONS'].includes(req.method!)) &&
    req.headers.origin !== origin
  )
    throw new Error('Cross-origin preview mutation refused');
}

function fail(res: ServerResponse, status = 403) {
  if (res.writableEnded || res.destroyed) return;
  // Part of an answer cannot become an error page.
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
  res.end(
    status === 429
      ? 'Preview connection limit reached. Close unused previews and retry.'
      : status >= 500
        ? 'Preview temporarily unavailable. Please retry.'
        : 'Preview unavailable or access expired. Reopen it from OpenMAIC.',
  );
}

/** Use only path/query: a client request can never select the upstream host or port. */
function upstreamUrl(target: PreviewUpstream, path: URL, search = path.search) {
  const url = new URL(target.url);
  url.pathname = path.pathname;
  url.search = search;
  return url;
}

/** The connection to the application, closed with the exchange. */
function connect(
  previews: PreviewService,
  ticket: string,
  host: string,
  target: PreviewUpstream,
  url: URL,
  options: http.RequestOptions,
  signal: AbortSignal,
) {
  const agent =
    target.transport === 'sdk'
      ? previewAgent((closed) => previews.openPreviewConnection(ticket, host, closed))
      : new https.Agent({ keepAlive: false, maxSockets: 1 });
  const upstream = (target.transport === 'native' ? https : http).request(url, {
    ...options,
    timeout: 30_000,
    agent,
  });
  upstream.on('timeout', () => upstream.destroy());
  signal.addEventListener(
    'abort',
    () => {
      upstream.destroy();
      agent.destroy();
    },
    { once: true },
  );
  return upstream;
}

/** The page that opened a preview, or its shell, exchanges a ticket for the cookie. */
async function exchange(
  previews: PreviewService,
  req: IncomingMessage,
  res: ServerResponse,
  site: Site,
  renewing: boolean,
) {
  if (!renewing) checkOrigin(req, site);
  if (
    req.method !== 'POST' ||
    !req.headers['content-type']?.startsWith(renewing ? 'text/plain' : 'application/json')
  )
    throw new Error('Invalid exchange');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new Error('Body limit');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString();
  const ticket = renewing ? body : JSON.parse(body).ticket;
  if (!isTicket(ticket)) throw new Error('Invalid ticket');
  const target = await resolve(previews, ticket, site.host, {
    document: true,
    bootstrap: !renewing,
  });
  const headers = {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'set-cookie': previewAuthorizationCookies(site.cookieName, ticket, target.expiresAt),
  };
  if (renewing) {
    // The owner page exchanges its newly issued grant directly. The
    // learner document receives neither the bearer nor an activity signal.
    if (
      (target.transport !== 'document' && target.renewableDocument !== true) ||
      typeof target.appOrigin !== 'string' ||
      req.headers.origin !== target.appOrigin
    )
      throw new Error('Invalid renewal origin');
    res.writeHead(200, {
      ...headers,
      'access-control-allow-origin': target.appOrigin,
      'access-control-allow-credentials': 'true',
      vary: 'Origin',
    });
    res.end(JSON.stringify({ expiresAt: target.expiresAt }));
    return;
  }
  res.writeHead(200, headers);
  // Bootstrap requires the raw signed ticket, never just the app's cookie.
  res.end(
    JSON.stringify({
      activityKey: previewActivityKey(site.host),
      expiresAt: target.expiresAt,
      appOrigin: target.appOrigin,
      standaloneDocument: target.transport === 'document',
    }),
  );
}

async function recordActivity(
  previews: PreviewService,
  req: IncomingMessage,
  res: ServerResponse,
  site: Site,
) {
  checkOrigin(req, site);
  if (req.method !== 'POST') throw new Error('Invalid activity signal');
  const ticket = token(req, site);
  const proof = req.headers['x-openmaic-preview-activity'];
  if (
    typeof proof !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
    !timingSafeEqual(Buffer.from(proof), Buffer.from(previewActivityKey(site.host)))
  )
    throw new Error('Invalid activity capability');
  const target = await resolve(previews, ticket, site.host, { activity: true });
  const renewed = target.authorization;
  if (renewed) {
    if (!isTicket(renewed.ticket) || renewed.expiresAt !== target.expiresAt)
      throw new PreviewError(502);
    // The workbench can own fixed-page renewal. Input still records activity
    // and reports a possible earlier deadline without replacing a shared cookie.
    res.setHeader('x-openmaic-preview-expires-at', String(renewed.expiresAt));
    if (req.headers['x-openmaic-preview-renew'] !== 'owner')
      res.setHeader(
        'set-cookie',
        previewAuthorizationCookies(site.cookieName, renewed.ticket, renewed.expiresAt),
      );
  }
  res.writeHead(204, { 'cache-control': 'no-store' });
  res.end();
}

async function answer(
  previews: PreviewService,
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal,
) {
  const site = siteOf(req);
  const path = new URL(req.url!, site.origin);
  if (
    req.headers['sec-fetch-dest'] === 'serviceworker' ||
    req.headers['service-worker'] === 'script'
  )
    throw new Error('Preview service workers are disabled');
  if (path.pathname === '/__openmaic_preview' && req.method === 'GET') {
    const nonce = randomBytes(18).toString('base64');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-src 'self'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors *`,
    });
    res.end(previewShell(nonce));
    return;
  }
  if (path.pathname === '/__openmaic_authorize' || path.pathname === '/__openmaic_renew')
    return exchange(previews, req, res, site, path.pathname === '/__openmaic_renew');
  if (path.pathname === '/__openmaic_activity') return recordActivity(previews, req, res, site);
  checkOrigin(req, site);
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method!))
    throw new Error('Unsupported method');
  const ticket = token(req, site);
  // Keep the browser document at the application root: GET forms replace its
  // query, while implicit POST forms retain it. The selector is never forwarded.
  const documentUrl = path.pathname === '/' && path.search === '?__openmaic_document=1';
  const document = documentUrl && ['GET', 'HEAD'].includes(req.method!);
  const target = await resolve(previews, ticket, site.host, { document });
  // The browser may have left before the upstream cleanup listener exists.
  if (signal.aborted) return;
  if (target.transport === 'document') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // Same-origin form POSTs need their Origin; cross-origin referrers remain suppressed.
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
    });
    res.end(req.method === 'HEAD' ? undefined : target.html);
    return;
  }
  const application = target as PreviewUpstream;
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return fail(res, 413);
  const upstream = connect(
    previews,
    ticket,
    site.host,
    application,
    upstreamUrl(application, path, documentUrl ? '' : path.search),
    { method: req.method, headers: headersFor(req, site, application) },
    signal,
  );
  upstream.on('response', (reply) => {
    try {
      res.writeHead(reply.statusCode ?? 502, responseHeaders(reply.headers, site, application));
    } catch {
      reply.destroy();
      fail(res, 502);
      return;
    }
    // Also ends the browser's side when the application's ends early.
    pipeline(reply, res, () => {});
  });
  const timer = setTimeout(
    () => upstream.destroy(),
    Math.max(1, Math.min(REQUEST_TIMEOUT_MS, target.expiresAt - Date.now())),
  );
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  let sent = 0;
  req.on('data', (chunk) => {
    sent += chunk.length;
    if (sent > MAX_BODY) {
      upstream.destroy();
      fail(res, 413);
    }
  });
  upstream.on('error', (error) =>
    fail(res, error instanceof SandboxError && error.status === 429 ? 429 : 502),
  );
  watchAuthorization(previews, ticket, site.host, signal, () => upstream.destroy());
  req.pipe(upstream);
}

/** Answer a request whose Host is a preview's. Aborting `signal` ends the exchange. */
export async function servePreview(
  previews: PreviewService,
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const slow = setTimeout(() => req.destroy(), REQUEST_TIMEOUT_MS);
  req.once('close', () => clearTimeout(slow));
  signal.addEventListener('abort', () => res.destroy(), { once: true });
  try {
    await answer(previews, req, res, signal);
  } catch (error) {
    refusePreview(res, error);
  }
}

/** The answer to a request a preview does not take, or one for another spelling of its host. */
export function refusePreview(res: ServerResponse, error?: unknown): void {
  fail(res, error instanceof PreviewError ? error.status : 403);
}

export function refuseUpgrade(socket: Duplex, status = 403): void {
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`,
    // The other side may never close its half.
    () => socket.destroy(),
  );
}

/** Connect a WebSocket whose Host is a preview's. Aborting `signal` ends it. */
export async function upgradePreview(
  previews: PreviewService,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  signal: AbortSignal,
): Promise<void> {
  signal.addEventListener('abort', () => socket.destroy(), { once: true });
  try {
    const site = siteOf(req);
    checkOrigin(req, site, true);
    if (req.headers.upgrade?.toLowerCase() !== 'websocket') throw new Error('Invalid upgrade');
    const ticket = token(req, site);
    const target = (await resolve(previews, ticket, site.host)) as PreviewUpstream;
    if (signal.aborted) return;
    const upstream = connect(
      previews,
      ticket,
      site.host,
      target,
      upstreamUrl(target, new URL(req.url!, site.origin)),
      { headers: headersFor(req, site, target, true) },
      signal,
    );
    upstream.on('upgrade', (reply, remote, remoteHead) => {
      const close = () => {
        remote.destroy();
        socket.destroy();
      };
      remote.on('error', close);
      remote.on('close', close);
      // The browser has ended its side, and all of it has been passed on.
      remote.on('finish', close);
      signal.addEventListener('abort', close, { once: true });
      try {
        const headers = responseHeaders(reply.headers, site, target);
        headers.connection = 'Upgrade';
        headers.upgrade = 'websocket';
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            Object.entries(headers)
              .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}\r\n`))
              .join('') +
            '\r\n',
        );
      } catch {
        close();
        return;
      }
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      socket.pipe(remote);
      remote.pipe(socket);
      // Revocation is bounded even for existing WS sessions; clients reconnect through authorization.
      const timer = setTimeout(close, Math.max(1, Math.min(60_000, target.expiresAt - Date.now())));
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      watchAuthorization(previews, ticket, site.host, signal, close);
    });
    upstream.on('response', (reply) => {
      reply.destroy();
      socket.destroy();
    });
    upstream.on('error', () => socket.destroy());
    upstream.end();
  } catch (error) {
    refuseUpgrade(socket, error instanceof PreviewError ? error.status : 403);
  }
}
