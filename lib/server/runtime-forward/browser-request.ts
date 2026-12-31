/**
 * The browser's side of the Runtime contract, `/api/v1/*`: who the request
 * comes from, whether this site's own page sent it, and which parts of it go
 * on. The web server and the Runtime itself both answer it with this.
 */
import {
  IDEMPOTENCY_KEY_HEADER,
  operations,
  type ErrorCode,
  type OperationDefinition,
} from '@/runtime/contract';
import { readCappedStream, type ReadBytes } from '@/runtime/server/request';
import { matchRoute } from '@/runtime/server/router';
import { resolveSetCookies } from '@/lib/server/identity/set-cookie';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { isSameOriginJsonRequest } from '@/lib/persistence/owner-claim-http';

import { answerHeaders, RuntimeUnavailableError, type RuntimeCall } from './forward';
import { whileOwnedBy } from './stream-owner';

/** A call whose body is still on its way; without `readBytes` it has none. */
export interface BrowserCall extends Omit<RuntimeCall, 'body'> {
  readonly readBytes?: ReadBytes;
}

function refuse(status: number, code: ErrorCode, message: string, headers = new Headers()) {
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

/** For a Runtime in another process: the call goes out once its whole body is here. */
export function withBodyRead(
  call: (call: RuntimeCall) => Promise<Response>,
): (call: BrowserCall) => Promise<Response> {
  return async ({ readBytes, ...rest }) => {
    if (!readBytes) return call(rest);
    const { maxBodyBytes }: OperationDefinition = operations[rest.operationId];
    const body = await readBytes(maxBodyBytes!);
    if (body) return call({ ...rest, body });
    return refuse(413, 'INVALID_REQUEST', `The body may be at most ${maxBodyBytes} bytes`);
  };
}

/**
 * Answers one browser request to `/api/v1/*`. `call` reaches the Runtime: over
 * HTTP from the web server ({@link withBodyRead}), or in the same process,
 * which reads the body itself once it has room for it.
 */
export async function answerBrowserRequest(
  req: Request,
  call: (call: BrowserCall) => Promise<Response>,
): Promise<Response> {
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
    const query = Object.keys(operation.query?.properties ?? {}).map(
      (name) => [name, url.searchParams.get(name) ?? undefined] as const,
    );
    const sent = (name: string) => req.headers.get(name) ?? undefined;
    let answer: Response;
    try {
      answer = await call({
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
        ...((operation.body || operation.method === 'PUT') && {
          readBytes: (maxBytes) => readCappedStream(req, maxBytes),
        }),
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
