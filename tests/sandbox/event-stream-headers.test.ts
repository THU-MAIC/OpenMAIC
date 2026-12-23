import { expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const service = vi.hoisted(() => ({ terminalStream: vi.fn() }));
vi.mock('@/lib/server/identity/with-owner', () => ({
  withRequestOwner: (
    _request: Request,
    handle: (principal: unknown, headers: Headers) => Promise<Response>,
  ) => handle({ ownerId: 'owner-a' }, new Headers({ 'x-owner': 'a' })),
}));
vi.mock('@/lib/server/sandbox/service', () => ({
  SandboxService: { forOwner: async () => service },
}));
vi.mock('@/lib/server/pbl-v3/store', () => ({
  LearningStore: {
    open: async () => ({ get: async () => ({ environment_id: 'env' }), roles: async () => [] }),
  },
}));
vi.mock('@/lib/server/pbl-v3/runtime', () => ({ learningView: async () => ({}) }));
vi.mock('@/lib/server/pbl-v3/workbench', () => ({ workbenchView: async () => null }));
vi.mock('@/lib/server/pbl-v3/environment', () => ({ environmentReleaseCommitted: () => false }));

import { GET as learningEvents } from '@/app/api/pbl/v3/events/route';
import { GET as learningTerminal } from '@/app/api/pbl/v3/workspace/terminal/route';
import { GET as sandboxTerminal } from '@/app/api/sandbox/environments/[id]/terminals/[terminalId]/events/route';
import { sandboxPrincipalResponse } from '@/lib/server/sandbox/http';

const request = (path: string) =>
  new Request(`http://localhost${path}`, { headers: { 'x-openmaic-sandbox': '1' } });

// The shared response boundary sets the final headers, so it is not mocked here.
it.each([
  [
    'sandbox terminal',
    () =>
      sandboxTerminal(request('/'), {
        params: Promise.resolve({ id: 'env', terminalId: 'terminal' }),
      }),
  ],
  [
    'learning terminal',
    () => learningTerminal(request('/?id=session&environmentId=env&terminalId=terminal')),
  ],
  ['learning events', () => learningEvents(request('/?id=session'))],
])('sends the %s stream uncompressed and uncached', async (_name, open) => {
  service.terminalStream.mockResolvedValue(new Blob(['data: hi\n\n']).stream());
  const response = await open();
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
  expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
  expect(response.headers.get('x-owner')).toBe('a');
  await response.body?.cancel();
});

it('leaves other answers compressible', async () => {
  const response = await sandboxPrincipalResponse(request('/'), async () => Response.json({}));
  expect(response.headers.get('cache-control')).toBe('no-store');
});
