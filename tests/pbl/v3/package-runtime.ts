import { expect, vi } from 'vitest';
import { pblExtrasHandlers } from '@/runtime/handlers/pbl-extras';

/** Run the browser's real package requests against the two Runtime handlers. */
export function serveProjectPackages(ownerId: string) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const request = new Request(new URL(String(url), 'http://localhost'), init);
    expect(request.headers.get('x-openmaic-sandbox')).toBe('1');
    const path = new URL(request.url).pathname;
    const install = path === '/api/v1/pbl-studies/packages/install';
    if (!install) expect(path).toBe('/api/v1/pbl-studies/packages/export');
    const handler = install
      ? pblExtrasHandlers.installPblPackages
      : pblExtrasHandlers.exportPblPackages;
    const result = await handler({
      caller: {
        channel: 'service',
        principal: {
          ownerId,
          kind: 'anonymous',
          assurance: 'unverified-legacy',
          roles: new Set(),
        },
      },
      idempotencyKey: request.headers.get('idempotency-key')!,
      body: await request.json(),
      params: {},
      headers: Object.fromEntries(request.headers),
      afterSeq: 0,
      query: undefined,
      signal: request.signal,
    });
    return Response.json(result.kind === 'error' ? { error: result.error } : result.body, {
      status: result.status,
    });
  });
}
