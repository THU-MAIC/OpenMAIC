import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
const issue = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/identity/with-owner', () => ({
  withRequestOwner: async (_req: Request, handle: (p: unknown, h: Headers) => Promise<Response>) =>
    handle({ ownerId: 'owner' }, new Headers()),
}));
vi.mock('@/lib/server/pbl-v3/application', () => ({ applicationRequest: issue }));
import { POST as openApplication } from '@/app/api/pbl/v3/application/route';

// A preview answers to the page that opened it. That page is known from the request
// itself, once it is checked to come from this application, never from its body.
describe('the page origin of a learning application preview', () => {
  const send = (headers: Record<string, string>) =>
    openApplication(
      new Request('http://localhost:3000/api', {
        method: 'POST',
        headers: { 'x-openmaic-sandbox': '1', 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          port: 8000,
          origin: 'http://body.example',
          appOrigin: 'http://body.example',
          pageOrigin: 'http://body.example',
        }),
      }),
    );
  beforeEach(() => {
    vi.resetAllMocks();
    issue.mockResolvedValue({});
  });

  it('is the origin of the checked request', async () => {
    const response = await send({
      origin: 'http://localhost:3000',
      'sec-fetch-site': 'same-origin',
    });
    expect(response.status).toBe(200);
    expect(issue.mock.lastCall?.at(-1)).toBe('http://localhost:3000');
  });

  it('is left to the configuration when the request names none', async () => {
    expect((await send({})).status).toBe(200);
    expect(issue.mock.lastCall?.at(-1)).toBeUndefined();
  });

  it.each([
    { origin: 'http://other.example:3000' },
    { origin: 'http://127.0.0.1:3000' },
    { origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' },
    { origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' },
  ])('is never taken from another site: %o', async (headers) => {
    expect((await send(headers as Record<string, string>)).status).toBe(403);
    expect(issue).not.toHaveBeenCalled();
  });
});
