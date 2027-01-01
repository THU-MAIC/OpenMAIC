/** A service on a real socket, and a host's hook that keeps what it was told. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { configureServiceCalls } from '@/lib/server/service-calls';
import type { ServiceCallContext, ServiceCallHooks } from '@/lib/server/service-calls';

export interface Received {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export type Answer = (request: Received, response: ServerResponse) => void | Promise<void>;

export interface Service {
  readonly url: string;
  readonly received: Received[];
  /** How the requests from now on are answered. */
  answer: Answer;
  close(): Promise<void>;
}

export async function startService(): Promise<Service> {
  const received: Received[] = [];
  const service = { answer: (_request, response) => void response.end('{}') } as {
    answer: Answer;
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      received.push(request);
      void service.answer(request, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(service, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}

export function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req-1' });
  response.end(JSON.stringify(body));
}

/** Register a hook that notes each call and does `fetch`, or sends the request on. */
export function registerHost(
  fetch: ServiceCallHooks['fetch'] = (_context, request, next) => next(request),
): ServiceCallContext[] {
  const calls: ServiceCallContext[] = [];
  configureServiceCalls({
    name: 'test-host',
    fetch: (context, request, next) => {
      calls.push(context);
      return fetch(context, request, next);
    },
  });
  return calls;
}

export const REFUSAL = {
  allow: false,
  status: 402,
  code: 'QUOTA_USED_UP',
  message: 'Your quota is used up',
  headers: { 'retry-after': '60' },
} as const;
