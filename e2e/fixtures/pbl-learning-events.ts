import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test as base, type Request, type Route } from '@playwright/test';
import type { LearningSnapshot } from '@/lib/pbl/v3/event-stream';

export const studyRoot = '/api/v1/pbl-studies';

/** The command name and key come from the path and header. */
export function studyCommand(request: Request) {
  const { pathname } = new URL(request.url());
  if (request.method() !== 'POST' || !pathname.startsWith(studyRoot + '/')) return;
  const type = pathname.split('/').at(-1)!;
  if (type === 'activity' || type === 'onboarding') return;
  return { ...request.postDataJSON(), type, id: request.headers()['idempotency-key'] };
}

/** The SDK reads the snapshot separately from a command's receipt. */
export function answerStudy(
  route: Route,
  view: { id: string; revision: number },
  result?: unknown,
) {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  expect(request.headers()['x-openmaic-sandbox']).toBe('1');
  if (request.method() === 'GET') {
    expect(path).toBe(studyRoot + '/' + view.id + '/snapshot');
    return route.fulfill({ json: { view, seq: view.revision } });
  }
  const idempotencyKey = request.headers()['idempotency-key'];
  expect(idempotencyKey).toBeTruthy();
  const activity = path === studyRoot + '/activity';
  if (!activity && path !== studyRoot)
    expect(path.startsWith(studyRoot + '/' + view.id + '/')).toBe(true);
  return route.fulfill({
    status: 202,
    json: {
      idempotencyKey,
      resource: activity
        ? { type: 'course', id: request.postDataJSON().courseId }
        : { type: 'pbl_study', id: view.id },
      duplicate: false,
      seq: view.revision,
      result: activity ? { recorded: true } : result,
    },
  });
}

/** Keep the real browser stream/parser while commands use each spec's mutable fixtures. */
export const test = base.extend<{
  learningEvents: (snapshot: () => LearningSnapshot) => Promise<() => void>;
}>({
  learningEvents: async ({ page }, use) => {
    const clients = new Set<ServerResponse>();
    let snapshot: (() => LearningSnapshot) | undefined;
    const send = (response: ServerResponse) => {
      if (snapshot && !response.destroyed) {
        const { view, workbench } = snapshot();
        const frame = { type: 'snapshot', seq: view.revision, view, workbench };
        response.write('event: snapshot\ndata: ' + JSON.stringify(frame) + '\n\n');
      }
    };
    const publish = () => clients.forEach(send);
    const server = createServer((request, response) => {
      response.setHeader('access-control-allow-origin', request.headers.origin ?? '*');
      response.setHeader('access-control-allow-headers', 'x-openmaic-sandbox');
      if (request.method === 'OPTIONS') {
        response.writeHead(204).end();
        return;
      }
      if (request.headers['x-openmaic-sandbox'] !== '1') {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      clients.add(response);
      response.on('close', () => clients.delete(response));
      send(response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const changed = (response: import('@playwright/test').Response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith(studyRoot) && !path.endsWith('/events')) publish();
    };
    page.on('response', changed);
    try {
      await use(async (readSnapshot) => {
        snapshot = readSnapshot;
        await page.route('**/api/v1/pbl-studies/*/events', (route) =>
          route.continue({ url: `http://127.0.0.1:${port}/events` }),
        );
        return publish;
      });
    } finally {
      page.off('response', changed);
      for (const client of clients) client.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
});
