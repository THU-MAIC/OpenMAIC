import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { acceptingTarget, isDepartedTarget } from '@/lib/server/render-queue/targets';

const { lookup, proxyFetch } = vi.hoisted(() => ({ lookup: vi.fn(), proxyFetch: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch }));

beforeEach(() => {
  vi.stubEnv('RENDER_SERVICE_URL', 'http://render-service:9000');
  vi.stubEnv('RENDER_SERVICE_PODS_URL', 'http://replicas:9000/render/');
  lookup.mockReset();
  proxyFetch.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

it('requires owner binding and the current source version on each individual replica', async () => {
  lookup.mockResolvedValue([1, 2, 3, 4, 5].map((n) => ({ address: '192.0.2.' + n })));
  const headers = { 'x-openmaic-render-owner-bound': '1' };
  proxyFetch
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ sourceVersion: 1 }))
    .mockResolvedValueOnce(Response.json({ sourceVersion: 2 }, { headers }))
    .mockResolvedValueOnce(Response.json({ sourceVersion: 1, accepting: false }, { headers }))
    .mockResolvedValueOnce(Response.json({ sourceVersion: 1 }, { headers }));
  expect(await acceptingTarget()).toBe('http://192.0.2.5:9000/render');
  expect(lookup).toHaveBeenCalledWith('replicas', { all: true });
  expect(proxyFetch).toHaveBeenCalledWith('http://192.0.2.5:9000/render/health', expect.anything());
});

it('never falls back to the load balancer for an invalid discovery URL', async () => {
  vi.stubEnv('RENDER_SERVICE_PODS_URL', 'invalid');
  expect(await acceptingTarget()).toBeNull();
  expect(proxyFetch).not.toHaveBeenCalled();
});

it('only retires a failed cancellation when a nonempty lookup excludes the address', async () => {
  const target = 'http://[2001:db8::1]:9000/render';
  lookup
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ address: '2001:db8::1' }])
    .mockResolvedValue([{ address: '2001:db8::2' }]);
  expect(await isDepartedTarget(target)).toBe(false);
  expect(await isDepartedTarget(target)).toBe(false);
  expect(await isDepartedTarget(target)).toBe(false);
  expect(await isDepartedTarget(target)).toBe(true);
  expect(await isDepartedTarget('http://render-service:9000')).toBe(false);
});
