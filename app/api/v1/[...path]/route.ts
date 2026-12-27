/**
 *   /api/v1/*
 *     The Runtime contract (`runtime/contract`) for this app's own pages: the
 *     same operations, bodies and answers as the Runtime's `/v1/*`, without a
 *     token. The owner is resolved here as for every other route, and the
 *     request goes on to the Runtime with this server's service key
 *     (`lib/server/runtime-forward`). Anything the contract does not define
 *     stays here (404 or 405).
 *
 *     A stream ends once the browser is signed out or signed in as someone else.
 *
 *     503 `RUNTIME_UNAVAILABLE` while the Runtime cannot be reached.
 */
import {
  IDEMPOTENCY_KEY_HEADER,
  operations,
  type ErrorCode,
  type OperationDefinition,
} from '@/runtime/contract';
import { matchRoute } from '@/runtime/server/router';
import { resolveSetCookies } from '@/lib/server/identity/set-cookie';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { isSameOriginJsonRequest } from '@/lib/persistence/owner-claim-http';
import { capBodyStream } from '@/lib/server/capped-stream';
import {
  answerHeaders,
  callRuntime,
  RuntimeUnavailableError,
} from '@/lib/server/runtime-forward/forward';
import { whileOwnedBy } from '@/lib/server/runtime-forward/stream-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function refuse(status: number, code: ErrorCode, message: string, headers: Headers) {
  headers.set('cache-control', 'no-store');
  return Response.json({ error: { code, message } }, { status, headers });
}

/**
 * Whether a `POST` can come from another site's page. A form cannot declare
 * JSON, and a script of another origin needs a CORS preflight for it, which
 * this app does not grant; `Sec-Fetch-Site` says so where the browser sends it.
 * A `PUT` needs that preflight whatever it carries.
 */
function isFromAnotherSite(headers: Headers): boolean {
  const site = headers.get('sec-fetch-site');
  const type = headers.get('content-type')?.split(';', 1)[0]!.trim().toLowerCase();
  return type !== 'application/json' || (site !== null && site !== 'same-origin');
}

/** The body, or null as soon as it is larger than the operation allows. */
async function readCapped(req: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  if (Number(req.headers.get('content-length')) > maxBytes) return null;
  if (!req.body) return new ArrayBuffer(0);
  const capped = capBodyStream(req.body, maxBytes);
  try {
    return await new Response(capped.stream).arrayBuffer();
  } catch (error) {
    if (capped.exceeded()) return null;
    throw error;
  }
}

async function forward(req: Request): Promise<Response> {
  return withRequestOwner(req, async (principal, ownerHeaders) => {
    const url = new URL(req.url);
    const route = matchRoute(req.method, url.pathname.replace(/^\/api/, ''));
    if (route.kind === 'not-found') return refuse(404, 'NOT_FOUND', 'Not found', ownerHeaders);
    if (route.kind === 'method-not-allowed') {
      ownerHeaders.set('allow', route.allow.join(', '));
      return refuse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', ownerHeaders);
    }
    const operation: OperationDefinition = operations[route.operationId];
    // Project files, terminal streams and the sandbox's settings require a
    // deliberate same-origin browser client even for reads. Native SDK callers
    // authenticate directly.
    if (operation.tag === 'pbl-studies' || operation.tag === 'sandbox-settings') {
      const site = req.headers.get('sec-fetch-site');
      if (
        req.headers.get('x-openmaic-sandbox') !== '1' ||
        (site !== null && site !== 'same-origin') ||
        ((operation.command || (operation.tag === 'sandbox-settings' && req.method !== 'GET')) &&
          !isSameOriginJsonRequest(req))
      ) {
        return refuse(
          403,
          'SANDBOX_CSRF',
          'A same-origin project request is required.',
          ownerHeaders,
        );
      }
    }
    if (operation.method === 'POST' && isFromAnotherSite(req.headers)) {
      return refuse(403, 'FORBIDDEN', 'Changes are accepted from this site only', ownerHeaders);
    }
    // Reading a plan asks its provider with the owner's credential.
    const site = req.headers.get('sec-fetch-site');
    if (operation.tag === 'plans' && site !== null && site !== 'same-origin') {
      return refuse(403, 'FORBIDDEN', 'Plans are read from this site only', ownerHeaders);
    }
    let body: ArrayBuffer | undefined;
    if (operation.body || operation.method === 'PUT') {
      const maxBytes = operation.maxBodyBytes!;
      const read = await readCapped(req, maxBytes);
      if (!read) {
        const message = `The body may be at most ${maxBytes} bytes`;
        return refuse(413, 'INVALID_REQUEST', message, ownerHeaders);
      }
      body = read;
    }
    const query = Object.keys(operation.query?.properties ?? {}).map(
      (name) => [name, url.searchParams.get(name) ?? undefined] as const,
    );
    const sent = (name: string) => req.headers.get(name) ?? undefined;
    let answer: Response;
    try {
      answer = await callRuntime({
        operationId: route.operationId,
        principal,
        input: { ...Object.fromEntries(query), ...route.params },
        headers: {
          accept: sent('accept'),
          ...(route.operationId.startsWith('pblApplication') && { origin: sent('origin') }),
          [IDEMPOTENCY_KEY_HEADER]: sent(IDEMPOTENCY_KEY_HEADER),
          'last-event-id': sent('last-event-id'),
          range: sent('range'),
          'if-range': sent('if-range'),
        },
        caller: req.headers,
        body,
        signal: req.signal,
      });
    } catch (error) {
      if (!(error instanceof RuntimeUnavailableError)) throw error;
      ownerHeaders.set('retry-after', '5');
      return refuse(503, 'RUNTIME_UNAVAILABLE', error.message, ownerHeaders);
    }
    const headers = answerHeaders(answer);
    for (const cookie of ownerHeaders.getSetCookie()) headers.append('set-cookie', cookie);
    const streamed = headers.get('content-type')?.startsWith('text/event-stream');
    const content =
      streamed && answer.body ? whileOwnedBy(principal, req, answer.body) : answer.body;
    return new Response(content, {
      status: answer.status,
      headers: resolveSetCookies(headers),
    });
  });
}

export { forward as GET, forward as POST, forward as PUT };
