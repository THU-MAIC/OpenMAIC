import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// The Qwen voice-clone adapter now issues requests through undici's fetch with
// a pinned dispatcher, so the vendor double stands in for undici.
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: fetchMock };
});

function deleteRequest(apiKey?: string): NextRequest {
  return new NextRequest('http://localhost/api/generate/voice', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      voiceId: 'exported-vendor-id',
      action: 'delete',
      ...(apiKey ? { ttsApiKey: apiKey } : {}),
    }),
  });
}

describe('Qwen voice deletion authorization', () => {
  beforeEach(() => fetchMock.mockReset());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('is local-only when the provider uses a server-managed key', async () => {
    const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: { qwen: { preset: 'qwen-tts', apiKey: 'server-managed-key' } },
          slots: { tts: 'qwen:qwen3-tts-flash' },
        },
      },
      legacy: false,
      notices: [],
    });
    const fetchSpy = fetchMock;
    const { POST } = await import('@/app/api/generate/voice/route');

    const response = await POST(deleteRequest());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      deleted: false,
      vendorDeleted: false,
      localOnly: true,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a caller-owned key before provider deletion', async () => {
    const { POST } = await import('@/app/api/generate/voice/route');
    const response = await POST(deleteRequest('caller-owned-key'));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errorCode: 'INVALID_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
