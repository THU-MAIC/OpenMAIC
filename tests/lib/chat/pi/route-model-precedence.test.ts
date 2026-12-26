import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

// /api/chat/pi uses the deployment's classroom slot. The
// real resolveModel is used (with its provider plumbing stubbed) so these
// tests assert the model the route actually hands to the Pi runtime.

const mocks = vi.hoisted(() => ({
  getModelCalls: [] as Array<Record<string, unknown>>,
  runPiDirectorLoop: vi.fn(),
}));

vi.mock('@/lib/ai/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/providers')>();
  return {
    ...actual,
    getModel: (args: Parameters<typeof actual.getModel>[0]) => {
      mocks.getModelCalls.push({ ...args });
      return actual.getModel(args);
    },
  };
});

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('@/lib/chat/pi/director-loop', () => ({
  runPiDirectorLoop: mocks.runPiDirectorLoop,
}));

function makeRequest(model?: string, modelRoutes?: Record<string, unknown>): NextRequest {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (modelRoutes) headers['x-model-routes'] = JSON.stringify(modelRoutes);
  return new NextRequest('http://localhost/api/chat/pi', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      storeState: { stage: null, scenes: [], currentSceneId: null, mode: 'playback' },
      config: {
        agentIds: ['teacher'],
        agentConfigs: [
          { id: 'teacher', name: 'Teacher', role: 'teacher', persona: 'Teach', allowedActions: [] },
        ],
      },
      ...(model ? { model } : {}),
      apiKey: '',
    }),
  });
}

async function deployment(config: ModelConfigFile | null) {
  (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
    layer: config ? { source: 'deployment', config } : null,
    legacy: false,
    notices: [],
  });
}

async function post(request: NextRequest) {
  const { POST } = await import('@/app/api/chat/pi/route');
  const response = await POST(request);
  await response.text();
  return response;
}

function expectRuntimeModel(modelId: string) {
  expect(mocks.runPiDirectorLoop).toHaveBeenCalledOnce();
  expect(mocks.runPiDirectorLoop.mock.calls[0][0]).toMatchObject({
    languageModel: { modelId },
  });
}

describe('POST /api/chat/pi — classroom model precedence', () => {
  beforeEach(async () => {
    vi.resetModules();
    mocks.getModelCalls.length = 0;
    mocks.runPiDirectorLoop.mockReset();
    mocks.runPiDirectorLoop.mockResolvedValue(undefined);
    await deployment(null);
  });

  afterEach(async () => {
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
  });

  it('rejects retired route headers before invoking the classroom model', async () => {
    const { proxy } = await import('@/proxy');
    vi.stubEnv('ACCESS_CODE', '');
    try {
      const response = await proxy(
        makeRequest('openai:gpt-5.4-mini', {
          'chat-adapter': { model: 'anthropic:claude-sonnet-4' },
        }),
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('x-model-routes');
      expect(mocks.getModelCalls).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resolves the locked classroom slot with an empty legacy key', async () => {
    await deployment({
      providers: { openai: { preset: 'openai', apiKey: 'sk-operator' } },
      slots: { classroom: 'openai:gpt-5.4' },
      lock: ['classroom'],
    });
    const response = await post(makeRequest());

    expect(response.status).toBe(200);
    expect(mocks.getModelCalls.at(-1)).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-5.4',
      apiKey: 'sk-operator',
    });
    expectRuntimeModel('gpt-5.4');
  });

  it('streams a classroom answer from a keyless OpenAI-compatible model', async () => {
    await deployment({
      providers: { local: { preset: 'openai-compatible', baseUrl: 'https://llm.example.com/v1' } },
      slots: { classroom: 'local:llama3.3' },
    });
    mocks.runPiDirectorLoop.mockImplementationOnce(({ send }) =>
      send({ type: 'text_delta', data: { content: 'Hello' } }),
    );
    const { POST } = await import('@/app/api/chat/pi/route');
    const response = await POST(makeRequest());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Hello');
    expectRuntimeModel('llama3.3');
  });

  it('refuses OpenAI without a key before starting the classroom loop', async () => {
    await deployment({
      providers: { p: { preset: 'openai' } },
      slots: { classroom: 'p:gpt-5.4' },
    });
    const { POST } = await import('@/app/api/chat/pi/route');
    const response = await POST(makeRequest());
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ errorCode: 'MISSING_API_KEY' });
    expect(mocks.runPiDirectorLoop).not.toHaveBeenCalled();
  });

  it('rejects a legacy model before resolving a provider', async () => {
    const { POST } = await import('@/app/api/chat/pi/route');
    const response = await POST(makeRequest('bedrock:old-model'));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      errorCode: 'INVALID_REQUEST',
      error: expect.stringContaining('#migrating-from-the-legacy-configuration'),
    });
    expect(mocks.getModelCalls).toHaveLength(0);
  });
});
