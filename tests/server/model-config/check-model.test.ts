import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APICallError } from 'ai';

import { callModelSettings } from '@/tests/helpers/model-settings-handlers';

const mocks = vi.hoisted(() => ({
  callLLM: vi.fn(),
}));

vi.mock('@/lib/ai/llm', () => ({
  callLLM: mocks.callLLM,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const checkModel = (model?: string) =>
  callModelSettings('checkProvider', { id: 'operator', body: { capability: 'chat', model } });

describe('the check of a language model', () => {
  beforeEach(async () => {
    vi.resetModules();
    const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: { operator: { preset: 'openai', apiKey: 'test-key', models: ['gpt-5'] } },
        },
      },
      legacy: false,
      notices: [],
    });
    mocks.callLLM.mockReset();
    mocks.callLLM.mockResolvedValue({ text: 'OK' });
  });

  it('rejects requests without a model name', async () => {
    const res = await checkModel();
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json).toEqual({
      error: { code: 'MISSING_REQUIRED_FIELD', message: 'Model name is required' },
    });
    expect(mocks.callLLM).not.toHaveBeenCalled();
  });

  it('uses the unified LLM wrapper with thinking disabled for connection checks', async () => {
    const res = await checkModel('gpt-5');
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json).toEqual({ message: 'Connection successful', reply: 'OK' });
    expect(mocks.callLLM).toHaveBeenCalledWith(
      {
        model: expect.objectContaining({ modelId: 'gpt-5' }),
        prompt: 'Say "OK" if you can hear me.',
        maxOutputTokens: 64,
      },
      'verify-model',
      undefined,
      { mode: 'disabled', enabled: false },
    );
  });

  function apiCallError(statusCode: number) {
    return new APICallError({
      message: 'internal-secret-body',
      url: 'http://10.0.0.5/v1/chat/completions',
      requestBodyValues: {},
      statusCode,
      responseBody: 'internal-secret-body',
    });
  }

  it.each([
    [401, 403, 'PROVIDER_AUTH_FAILED', 'API key is invalid or expired'],
    [403, 403, 'PROVIDER_AUTH_FAILED', 'API key is invalid or expired'],
    [404, 404, 'PROVIDER_NOT_FOUND', 'Model not found or API endpoint error'],
    [429, 429, 'RATE_LIMITED', 'API rate limit exceeded, please try again later'],
    [502, 502, 'UPSTREAM_ERROR', 'API request failed (HTTP 5xx)'],
    [418, 502, 'UPSTREAM_ERROR', 'API request failed (HTTP 4xx)'],
  ])(
    'maps an upstream %i by status and never echoes the body',
    async (status, answered, code, message) => {
      mocks.callLLM.mockRejectedValue(apiCallError(status));

      const res = await checkModel('gpt-5');
      const json = await res.json();

      expect(res.status).toBe(answered);
      expect(json).toEqual({ error: { code, message } });
    },
  );

  it.each([
    new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:80') }),
    new Error('getaddrinfo ENOTFOUND internal.test'),
    new SyntaxError('Unexpected token < in JSON at position 0: <html>internal-secret</html>'),
    Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
  ])('answers a transport or parse failure with one fixed message (%s)', async (error) => {
    mocks.callLLM.mockRejectedValue(error);

    const res = await checkModel('gpt-5');

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: {
        code: 'PROVIDER_UNREACHABLE',
        message: 'Cannot connect to API server, please check the Base URL',
      },
    });
  });
});
