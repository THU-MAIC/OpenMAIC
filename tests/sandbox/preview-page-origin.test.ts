import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/server/identity/with-owner', () => ({
  withRequestOwner: async (_req: Request, handle: (p: unknown, h: Headers) => Promise<Response>) =>
    handle({ ownerId: 'owner', kind: 'user', roles: new Set() }, new Headers()),
}));
import { answerBrowserRequest } from '@/lib/server/runtime-forward/browser-request';
import type { CallRuntime } from '@/lib/server/runtime-forward/forward';

const STUDY = '4a1f2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

// A preview answers to the page that opened it. That page is known from the request
// itself, once it is checked to come from this application, never from its body.
describe('the page origin of a learning application preview', () => {
  const call = vi.fn<CallRuntime>();
  const send = (headers: Record<string, string>) =>
    answerBrowserRequest(
      new Request(`http://localhost:3000/api/v1/pbl-studies/${STUDY}/application/open`, {
        method: 'POST',
        headers: { 'x-openmaic-sandbox': '1', 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ port: 8000, origin: 'http://body.example' }),
      }),
      call,
    );
  const pageOrigin = () => call.mock.lastCall?.[0].headers?.origin;
  beforeEach(() => {
    call.mockReset().mockImplementation(async () => Response.json({}));
  });

  it('is the origin of the checked request', async () => {
    const own = { origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin' };
    expect((await send(own)).status).toBe(200);
    expect(pageOrigin()).toBe('http://localhost:3000');
  });

  it('is left to the configuration when the request names none', async () => {
    expect((await send({})).status).toBe(200);
    expect(pageOrigin()).toBeUndefined();
  });

  it.each([
    { origin: 'http://other.example:3000' },
    { origin: 'http://127.0.0.1:3000' },
    { origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' },
    { origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' },
  ])('is never taken from another site: %o', async (headers) => {
    expect((await send(headers as Record<string, string>)).status).toBe(403);
    expect(call).not.toHaveBeenCalled();
  });
});
