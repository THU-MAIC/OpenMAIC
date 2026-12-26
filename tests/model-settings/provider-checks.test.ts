import { afterEach, expect, it, vi } from 'vitest';

import { readProviderQuota, testProvider } from '@/lib/model-settings/provider-checks';

afterEach(() => vi.unstubAllGlobals());

const answering = (response: () => Response | Promise<Response>) => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

it('tests a provider by its id, and passes on what the server says of it', async () => {
  const fetchMock = answering(() => Response.json({ message: 'Connection successful' }));
  const body = { capability: 'chat' as const, model: 'acme-large' };
  expect(await testProvider('acme', body)).toEqual({ message: 'Connection successful' });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect([url, init?.method]).toEqual(['/api/v1/providers/acme/check', 'POST']);
  expect(JSON.parse(String(init?.body))).toEqual(body);

  answering(() =>
    Response.json({ error: { code: 'INVALID_CREDENTIALS', message: 'Bad key' } }, { status: 403 }),
  );
  await expect(testProvider('acme', body)).rejects.toMatchObject({
    code: 'INVALID_CREDENTIALS',
    message: 'Bad key',
  });
});

it('throws a lost connection, which is no answer of the provider', async () => {
  answering(() => Promise.reject(new TypeError('Failed to fetch')));
  await expect(testProvider('acme', { capability: 'image' })).rejects.toThrow('Failed to fetch');
});

it('takes a quota that cannot be read for unavailable', async () => {
  const quota = { status: 'available', windows: [], balances: [] };
  answering(() => Response.json(quota));
  expect(await readProviderQuota('acme')).toEqual(quota);
  answering(() => Response.json({ error: { code: 'X', message: '' } }, { status: 500 }));
  expect(await readProviderQuota('acme')).toEqual({ status: 'unavailable' });
});
