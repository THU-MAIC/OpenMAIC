// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readBootstrap } from '@/lib/bootstrap/read';
import type { Bootstrap } from '@/lib/bootstrap/types';

const bootstrap = { locale: 'en-US', homeMode: 'classic' } as Bootstrap;
const ask = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', ask);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  delete window.__OPENMAIC_BOOTSTRAP__;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  ask.mockReset();
});

it('is what the page came with', async () => {
  window.__OPENMAIC_BOOTSTRAP__ = bootstrap;
  expect(await readBootstrap()).toBe(bootstrap);
  expect(ask).not.toHaveBeenCalled();
});

it('is asked for otherwise, until the Runtime answers', async () => {
  ask
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(Response.json(bootstrap));
  const read = readBootstrap();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await read).toEqual(bootstrap);
  expect(ask).toHaveBeenCalledTimes(4);
  expect(ask).toHaveBeenCalledWith('/api/bootstrap', { cache: 'no-store' });
});
