/** What stands in front of a route: the gate, and the web server that passes requests on. */
import http, { type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import { checkedHostProxy, forwardToRuntime } from '@/lib/server/web-front';
import type { RuntimeWebExtensions } from '@/runtime/extensions';
import { passGate } from '@/runtime/server/gate';
import { createGateway } from '@/runtime/server/gateway';
import type { HandlerTable } from '@/runtime/server/handler';
import { listenWith } from '@/runtime/server/http';
import { webHeaders } from '@/runtime/server/node-web';

export interface GateAnswer extends Response {
  /** Whether the request goes on to a page or a route. */
  readonly passed: boolean;
  /** The request's headers from here on. */
  readonly forwarded: Headers;
}

/** What the gate makes of a request, with what it puts on the answer; `host/proxy.ts` comes first. */
export async function throughGate(request: Request): Promise<GateAnswer> {
  const { method, headers } = request;
  const gate = await passGate(new Request(request.url, { method, headers }), checkedHostProxy);
  const answer = new Response(gate.response?.body, {
    status: gate.response?.status,
    headers: gate.response?.headers,
  });
  gate.decorate(answer.headers);
  return Object.assign(answer, { passed: !gate.response, forwarded: gate.headers });
}

let forwarder: Promise<Server> | undefined;

const startForwarder = () =>
  new Promise<Server>((resolve) => {
    const server = http.createServer((req, res) => {
      const { pathname } = new URL(req.url!, 'http://localhost');
      forwardToRuntime(req, res, pathname, { headers: webHeaders(req), decorate: () => {} }).catch(
        () => res.destroy(),
      );
    });
    server.listen(0, '127.0.0.1', () => resolve(server.unref()));
  });

/** Send a request as it is over a connection of its own, and answer as soon as the headers are here. */
async function overHttp(port: number, request: Request): Promise<Response> {
  const { host, pathname, search } = new URL(request.url);
  const body = request.body && Buffer.from(await request.arrayBuffer());
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    http
      .request(
        {
          host: '127.0.0.1',
          port,
          agent: false,
          method: request.method,
          path: pathname + search,
          headers: { host, ...Object.fromEntries(request.headers) },
          signal: request.signal,
        },
        resolve,
      )
      .on('error', reject)
      .end(body);
  });
  const empty = request.method === 'HEAD' || [204, 304].includes(answer.statusCode!);
  if (empty) answer.resume();
  return new Response(empty ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>), {
    status: answer.statusCode,
    headers: webHeaders(answer),
  });
}

/**
 * A browser's request that has passed the gate, over real connections: through the web server to
 * the Runtime at `OPENMAIC_RUNTIME_URL`, and the answer as it arrives.
 */
export async function throughWebServer(request: Request): Promise<Response> {
  const { port } = (await (forwarder ??= startForwarder())).address() as AddressInfo;
  return overHttp(port, request);
}

/** The Runtime's listener as it serves browsers itself, with core's own routes. */
export async function startPublicGateway(
  extensions: RuntimeWebExtensions = {},
  handlers: HandlerTable = {},
) {
  const gateway = createGateway({
    authenticator: {
      localToken: undefined,
      localOwner: () => {
        throw new Error('A public listener has no local owner');
      },
      identity: {
        name: 'none',
        authenticatesRemoteCallers: false,
        authenticate: async () => ({ status: 'not-applicable' }),
      },
    },
    handlers,
    extensions,
    publicMode: { serviceKey: undefined },
  });
  const listener = await listenWith(gateway, '127.0.0.1', 0);
  const { port } = listener.address;
  return {
    port,
    send: (request: Request) => overHttp(port, request),
    close: () => listener.close(0),
  };
}
