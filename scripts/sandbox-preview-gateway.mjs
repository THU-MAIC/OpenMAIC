/** Optional stateless preview transport. No cloud key, database, course or model logic here. */
import http from 'node:http';
import https from 'node:https';
import {
  previewAuthorizationCookies,
  previewContentDisposition,
  validatePreviewTarget,
} from './sandbox-preview-policy.mjs';
import { previewShell } from './sandbox-preview-activity.mjs';
import { previewAgent } from './sandbox-preview-transport.mjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const originPattern = process.env.OPENMAIC_SANDBOX_PREVIEW_ORIGIN;
const backend = process.env.OPENMAIC_PREVIEW_BACKEND_ORIGIN;
const gatewayKey = process.env.OPENMAIC_PREVIEW_GATEWAY_KEY;
const port = Number(process.env.OPENMAIC_PREVIEW_LISTEN_PORT ?? 3201);
if (
  !originPattern ||
  originPattern.split('{id}').length !== 2 ||
  !backend ||
  !gatewayKey ||
  gatewayKey.length < 32
)
  throw new Error('Configure preview origin, backend origin and gateway key.');
const example = new URL(originPattern.replace('{id}', '00000000-0000-4000-8000-000000000000'));
const backendUrl = new URL('/api/sandbox/preview/resolve', backend);
if (
  backendUrl.username ||
  backendUrl.password ||
  !(
    backendUrl.protocol === 'https:' ||
    (backendUrl.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(backendUrl.hostname))
  )
)
  throw new Error('Preview backend requires HTTPS or loopback HTTP.');
const secure = example.protocol === 'https:';
if (!secure && !(example.protocol === 'http:' && example.hostname.endsWith('.localhost')))
  throw new Error('Public previews require HTTPS.');
const cookieName = secure ? '__Host-openmaic_preview' : 'openmaic_preview';
const maxBody = 16 * 1024 * 1024;
const hop = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
function hostOf(req) {
  const host = req.headers.host ?? '';
  const id = host.split('.')[0];
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
    new URL(originPattern.replace('{id}', id)).host !== host
  )
    throw new Error('Invalid preview host');
  return host;
}
function token(req) {
  const matches = (req.headers.cookie ?? '')
    .split(';')
    .map((x) => x.trim())
    .filter((x) => x.startsWith(cookieName + '='));
  if (matches.length !== 1) throw new Error('Preview authorization required');
  return matches[0].slice(cookieName.length + 1);
}
// A receipt confirms which cookie the browser kept. It cannot be used as a
// preview ticket or as an activity capability, and never leaves the two origins.
function deadlineReceipt(host, origin, ticket, expiresAt) {
  return createHmac('sha256', gatewayKey)
    .update('preview-deadline-v1:' + JSON.stringify([host, origin, ticket, expiresAt]))
    .digest('base64url');
}
function activityKey(host) {
  // The origin already binds owner/environment/port/epoch. Tabs share its cookie,
  // so a legitimate renewal must not invalidate another shell's private capability.
  return createHmac('sha256', gatewayKey)
    .update('preview-activity-v1:' + host)
    .digest('base64url');
}
// Each request and WebSocket upgrade rechecks the current grant epoch.
// Reusing a recently resolved target would allow writes after revocation.
class PreviewResolveError extends Error {
  constructor(statusCode) {
    super('Preview resolution failed.');
    this.statusCode = statusCode;
  }
}
async function resolve(ticket, host, activity = false, document = false, bootstrap = false) {
  const body = JSON.stringify({
    ticket,
    host,
    ...(activity ? { activity: true } : {}),
    ...(document ? { document: true } : {}),
    ...(bootstrap ? { bootstrap: true } : {}),
  });
  const at = String(Date.now());
  const auth =
    at +
    '.' +
    createHmac('sha256', gatewayKey)
      .update(at + '.' + body)
      .digest('hex');
  let r;
  try {
    r = await fetch(backendUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', 'x-openmaic-preview-gateway': auth },
      body,
    });
  } catch {
    throw new PreviewResolveError(503);
  }
  if (!r.ok) throw new PreviewResolveError(r.status >= 500 || r.status === 429 ? r.status : 403);
  try {
    const target = await r.json();
    if (target.transport === 'document') {
      if (
        !document ||
        (!bootstrap &&
          (typeof target.html !== 'string' ||
            !target.html ||
            Buffer.byteLength(target.html) > 1_048_576)) ||
        !Number.isFinite(target.expiresAt) ||
        target.expiresAt <= Date.now()
      )
        throw new Error('Invalid preview document');
    } else validatePreviewTarget(target);
    return target;
  } catch {
    throw new PreviewResolveError(502);
  }
}
function watchAuthorization(ticket, host, close) {
  let stopped = false,
    pending = false;
  const interval = setInterval(async () => {
    if (pending || stopped) return;
    pending = true;
    try {
      await resolve(ticket, host);
    } catch {
      if (!stopped) close();
    } finally {
      pending = false;
    }
  }, 5000);
  interval.unref();
  return () => {
    stopped = true;
    clearInterval(interval);
  };
}
function headersFor(req, target, upgrade = false) {
  const headers = {};
  const dynamic = new Set(
    String(req.headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((x) => x.trim()),
  );
  for (const [k, v] of Object.entries(req.headers)) {
    if (
      hop.has(k) ||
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
  const cookies = (req.headers.cookie ?? '')
    .split(';')
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith(cookieName + '='));
  if (cookies.length) headers.cookie = cookies.join('; ');
  headers.host = new URL(target.url).host;
  if (req.headers.origin) headers.origin = new URL(target.url).origin;
  if (upgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  }
  if (target.transport === 'native')
    headers['e2b-traffic-access-token'] = target.headers['e2b-traffic-access-token'];
  return headers;
}
function responseHeaders(incoming, target, host) {
  const headers = {};
  const dynamic = new Set(
    String(incoming.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((x) => x.trim()),
  );
  for (const [k, v] of Object.entries(incoming)) {
    if (
      hop.has(k) ||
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
  if (headers['content-disposition'])
    headers['content-disposition'] = previewContentDisposition(
      target.transport,
      incoming['content-type'],
      headers['content-disposition'],
    );
  headers['referrer-policy'] = 'no-referrer';
  headers['x-content-type-options'] = 'nosniff';
  if (incoming.location) {
    const next = new URL(incoming.location, target.url);
    if (next.origin !== new URL(target.url).origin)
      throw new Error('External preview redirect refused');
    headers.location = example.protocol + '//' + host + next.pathname + next.search + next.hash;
  }
  if (incoming['set-cookie'])
    headers['set-cookie'] = incoming['set-cookie']
      .filter((c) => c.split('=', 1)[0].trim() !== cookieName)
      .map((c) => c.replace(/;\s*domain=[^;]*/gi, ''));
  return headers;
}
function checkOrigin(req, host, upgrade = false) {
  if (
    (upgrade || !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) &&
    req.headers.origin !== example.protocol + '//' + host
  )
    throw new Error('Cross-origin preview mutation refused');
}
function fail(res, status = 403) {
  if (!res.headersSent)
    res.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
  res.end(
    status === 429
      ? 'Preview connection limit reached. Close unused previews and retry.'
      : status >= 500
        ? 'Preview temporarily unavailable. Please retry.'
        : 'Preview unavailable or access expired. Reopen it from OpenMAIC.',
  );
}
const server = http.createServer(async (req, res) => {
  try {
    const host = hostOf(req);
    const path = new URL(req.url, example.origin);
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
    if (path.pathname === '/__openmaic_authorize' || path.pathname === '/__openmaic_renew') {
      const renewing = path.pathname === '/__openmaic_renew';
      if (!renewing) checkOrigin(req, host);
      if (
        req.method !== 'POST' ||
        !req.headers['content-type']?.startsWith(renewing ? 'text/plain' : 'application/json')
      )
        throw new Error('Invalid exchange');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) throw new Error('Body limit');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString();
      const ticket = renewing ? body : JSON.parse(body).ticket;
      if (typeof ticket !== 'string' || ticket.length > 4096 || !/^[-_a-zA-Z0-9.]+$/.test(ticket))
        throw new Error('Invalid ticket');
      const target = await resolve(ticket, host, false, true, !renewing);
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
          'access-control-allow-origin': target.appOrigin,
          'access-control-allow-credentials': 'true',
          vary: 'Origin',
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'set-cookie': previewAuthorizationCookies(cookieName, ticket, target.expiresAt),
        });
        res.end(
          JSON.stringify({
            expiresAt: target.expiresAt,
            receipt: deadlineReceipt(host, target.appOrigin, ticket, target.expiresAt),
          }),
        );
        return;
      }
      res.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'set-cookie': previewAuthorizationCookies(cookieName, ticket, target.expiresAt),
      });
      // Bootstrap requires the raw signed ticket, never just the app's cookie.
      res.end(
        JSON.stringify({
          activityKey: activityKey(host),
          expiresAt: target.expiresAt,
          appOrigin: target.appOrigin,
          standaloneDocument: target.transport === 'document',
        }),
      );
      return;
    }
    if (path.pathname === '/__openmaic_confirm') {
      // A delayed postMessage can arrive after another response set the cookie.
      // Match the actual partitioned cookie without minting a grant, contacting
      // the sandbox, or returning any credential to the embedding page.
      const origin = req.headers.origin;
      if (
        !origin ||
        req.method !== 'POST' ||
        !req.headers['content-type']?.startsWith('text/plain')
      )
        throw new Error('Invalid preview confirmation');
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 128) throw new Error('Body limit');
      }
      const { expiresAt, receipt } = JSON.parse(body);
      if (
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now() ||
        typeof receipt !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(receipt) ||
        !timingSafeEqual(
          Buffer.from(receipt),
          Buffer.from(deadlineReceipt(host, origin, token(req), expiresAt)),
        )
      )
        throw new Error('Stale preview confirmation');
      res.writeHead(204, {
        'access-control-allow-origin': origin,
        'access-control-allow-credentials': 'true',
        vary: 'Origin',
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }
    if (path.pathname === '/__openmaic_activity') {
      checkOrigin(req, host);
      if (req.method !== 'POST') throw new Error('Invalid activity signal');
      const ticket = token(req);
      const proof = req.headers['x-openmaic-preview-activity'];
      const expected = activityKey(host);
      if (
        typeof proof !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
        !timingSafeEqual(Buffer.from(proof), Buffer.from(expected))
      )
        throw new Error('Invalid activity capability');
      const target = await resolve(ticket, host, true);
      const renewed = target.authorization;
      if (
        renewed &&
        (typeof renewed.ticket !== 'string' ||
          renewed.ticket.length > 4096 ||
          !/^[-_a-zA-Z0-9.]+$/.test(renewed.ticket) ||
          renewed.expiresAt !== target.expiresAt)
      )
        throw new PreviewResolveError(502);
      res.writeHead(204, {
        'cache-control': 'no-store',
        ...(renewed
          ? {
              'set-cookie': previewAuthorizationCookies(
                cookieName,
                renewed.ticket,
                renewed.expiresAt,
              ),
              'x-openmaic-preview-expires-at': String(renewed.expiresAt),
              'x-openmaic-preview-receipt': deadlineReceipt(
                host,
                target.appOrigin,
                renewed.ticket,
                renewed.expiresAt,
              ),
            }
          : {}),
      });
      res.end();
      return;
    }
    checkOrigin(req, host);
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method))
      throw new Error('Unsupported method');
    const ticket = token(req);
    // Keep the browser document at the application root: GET forms replace its
    // query, while implicit POST forms retain it. The selector is never forwarded.
    const documentUrl = path.pathname === '/' && path.search === '?__openmaic_document=1';
    const document = documentUrl && ['GET', 'HEAD'].includes(req.method);
    const target = await resolve(ticket, host, false, document);
    // The browser may have left before the upstream cleanup listener exists.
    if (res.destroyed) return;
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
    // Use only path/query: a client request can never select the upstream host or port.
    const url = new URL(target.url);
    url.pathname = path.pathname;
    url.search = documentUrl ? '' : path.search;
    if (Number(req.headers['content-length'] ?? 0) > maxBody) {
      fail(res, 413);
      return;
    }
    const agent =
      target.transport === 'sdk'
        ? previewAgent({ backend, gatewayKey, ticket, host })
        : new https.Agent({ keepAlive: false, maxSockets: 1 });
    const upstream = (target.transport === 'native' ? https : http).request(
      url,
      { method: req.method, headers: headersFor(req, target), timeout: 30_000, agent },
      (reply) => {
        try {
          res.writeHead(reply.statusCode ?? 502, responseHeaders(reply.headers, target, host));
          reply.pipe(res);
        } catch {
          reply.destroy();
          fail(res, 502);
        }
      },
    );
    const timer = setTimeout(
      () => upstream.destroy(),
      Math.max(1, Math.min(120_000, target.expiresAt - Date.now())),
    );
    let sent = 0;
    req.on('data', (chunk) => {
      sent += chunk.length;
      if (sent > maxBody) {
        upstream.destroy();
        fail(res, 413);
      }
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', (error) => fail(res, error.statusCode === 429 ? 429 : 502));
    const cancelWatch = watchAuthorization(ticket, host, () => upstream.destroy());
    res.on('close', () => {
      cancelWatch();
      clearTimeout(timer);
      upstream.destroy();
      agent.destroy();
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  } catch (error) {
    fail(res, error instanceof PreviewResolveError ? error.statusCode : 403);
  }
});
server.on('upgrade', async (req, socket, head) => {
  let upstream;
  let timer;
  try {
    const host = hostOf(req);
    checkOrigin(req, host, true);
    if (req.headers.upgrade?.toLowerCase() !== 'websocket') throw new Error('Invalid upgrade');
    const ticket = token(req);
    const target = await resolve(ticket, host);
    if (socket.destroyed) return;
    const path = new URL(req.url, example.origin);
    const url = new URL(target.url);
    url.pathname = path.pathname;
    url.search = path.search;
    const agent =
      target.transport === 'sdk'
        ? previewAgent({ backend, gatewayKey, ticket, host })
        : new https.Agent({ keepAlive: false, maxSockets: 1 });
    upstream = (target.transport === 'native' ? https : http).request(url, {
      headers: headersFor(req, target, true),
      timeout: 30_000,
      agent,
    });
    socket.on('close', () => agent.destroy());
    upstream.on('upgrade', (reply, remote, remoteHead) => {
      try {
        const headers = responseHeaders(reply.headers, target, host);
        headers.connection = 'Upgrade';
        headers.upgrade = 'websocket';
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            Object.entries(headers)
              .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}\r\n`))
              .join('') +
            '\r\n',
        );
        if (remoteHead.length) socket.write(remoteHead);
        if (head.length) remote.write(head);
        socket.pipe(remote);
        remote.pipe(socket);
        // Revocation is bounded even for existing WS sessions; clients reconnect through authorization.
        timer = setTimeout(
          () => {
            remote.destroy();
            socket.destroy();
          },
          Math.max(1, Math.min(60_000, target.expiresAt - Date.now())),
        );
        remote.on('error', () => socket.destroy());
        remote.on('close', () => socket.destroy());
        const cancelWatch = watchAuthorization(ticket, host, () => {
          remote.destroy();
          socket.destroy();
        });
        socket.on('close', () => {
          cancelWatch();
          clearTimeout(timer);
          remote.destroy();
        });
      } catch {
        remote.destroy();
        socket.destroy();
      }
    });
    upstream.on('response', (reply) => {
      reply.destroy();
      socket.destroy();
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.end();
  } catch (error) {
    const status = error instanceof PreviewResolveError ? error.statusCode : 403;
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
  }
});
server.headersTimeout = 15_000;
server.requestTimeout = 120_000;
server.listen(port, process.env.OPENMAIC_PREVIEW_LISTEN_HOST ?? '127.0.0.1', () =>
  console.log(`Sandbox preview gateway listening on ${port}`),
);
