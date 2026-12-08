import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/verify-pdf-provider/route';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';

const probe = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/provider-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/server/provider-fetch')>()),
  providerFetch: probe,
}));

beforeEach(() => {
  probe.mockReset();
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          pdf: {
            preset: 'mineru',
            apiKey: 'stored-key',
            baseUrl: 'https://documents.example',
          },
        },
      },
    },
    legacy: false,
    notices: [],
  });
});
afterEach(() => setDeploymentConfigForTests());

const verify = (body: unknown) =>
  POST(
    new Request('http://localhost/api/verify-pdf-provider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as NextRequest,
  );

it('probes the saved document endpoint using its stored credentials', async () => {
  probe.mockResolvedValue(new Response(null, { status: 404 }));
  const response = await verify({ provider: 'pdf' });
  expect(response.status).toBe(200);
  expect(probe).toHaveBeenCalledWith(
    'https://documents.example',
    expect.objectContaining({ headers: { Authorization: 'Bearer stored-key' } }),
    expect.objectContaining({ allowLocalNetworks: true, rejectRedirects: true }),
  );
});

it('reports a saved document probe failure without returning the transport error', async () => {
  probe.mockRejectedValue(new Error('private transport detail'));
  const response = await verify({ provider: 'pdf' });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    errorCode: 'INTERNAL_ERROR',
    error: 'Cannot connect to server, please check the Base URL',
  });
});
