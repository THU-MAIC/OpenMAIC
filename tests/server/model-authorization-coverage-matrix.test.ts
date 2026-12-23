// The route inventory detects listed resolver calls; direct SDK construction in a new route is not detected.
/** Every model-resolving request and worker uses the deployment authorization boundary. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

import { startTestEmbeddedRuntime } from '../helpers/embedded-runtime';

const mocks = vi.hoisted(() => ({
  upstream: vi.fn(),
  admitted: vi.fn(),
  model: 'allowed',
  saved: null as ModelConfigFile | null,
}));
vi.mock('@/lib/ai/providers', async (original) => ({
  ...(await original<typeof import('@/lib/ai/providers')>()),
  getModel: () => ({ model: {}, modelInfo: undefined }),
}));
vi.mock('@/lib/ai/llm', () => ({
  callLLM: async () => {
    mocks.upstream();
    return { text: '{"score":1,"comment":"OK"}' };
  },
}));
vi.mock('@/lib/chat/pi/director-loop', () => ({
  runPiDirectorLoop: async () => {
    mocks.upstream();
  },
}));
vi.mock('@/lib/pbl/v2/api/sse', () => ({
  createSSEResponse: () => {
    mocks.upstream();
    return new Response('ok');
  },
}));
vi.mock('@/lib/pbl/v2/api/locale', () => ({ applyRequestLocaleToProject: () => {} }));
vi.mock('@/lib/server/media/image-registry', async (original) => ({
  ...(await original<typeof import('@/lib/server/media/image-registry')>()),
  generateImage: async () => {
    mocks.upstream();
    return { url: 'https://cdn.example/image.png', width: 1024, height: 1024 };
  },
  testImageConnectivity: async () => {
    mocks.upstream();
    return { success: true, message: 'OK' };
  },
}));
vi.mock('@/lib/server/media/video-registry', async (original) => ({
  ...(await original<typeof import('@/lib/server/media/video-registry')>()),
  generateVideo: async () => {
    mocks.upstream();
    return { url: 'https://cdn.example/video.mp4', duration: 5 };
  },
  testVideoConnectivity: async () => {
    mocks.upstream();
    return { success: true, message: 'OK' };
  },
}));
vi.mock('@/lib/audio/tts-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/tts-providers')>()),
  generateTTS: async () => {
    mocks.upstream();
    return { audio: new Uint8Array([1]), format: 'mp3' };
  },
}));
vi.mock('@/lib/audio/asr-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/asr-providers')>()),
  transcribeAudio: async () => {
    mocks.upstream();
    return { text: 'OK' };
  },
}));
vi.mock('@/lib/audio/voice-registration', async (original) => ({
  ...(await original<typeof import('@/lib/audio/voice-registration')>()),
  getVoiceRegistrationAdapter: () => ({
    supportsRegistration: () => true,
    voiceExists: async () => {
      mocks.upstream();
      return true;
    },
  }),
}));
vi.mock('@/lib/server/identity/resolve', async (original) => ({
  ...(await original<typeof import('@/lib/server/identity/resolve')>()),
  ...(await import('../helpers/owner-resolution-mock')).ownerResolveModule(() => 'test-owner'),
}));
vi.mock('@/lib/config/feature-flags', async (original) => ({
  ...(await original<typeof import('@/lib/config/feature-flags')>()),
  isServerPersistenceConfigured: () => true,
  isAgentRuntimeConfigured: () => true,
}));
vi.mock('@/lib/persistence/owner-merges', async (original) => ({
  ...(await original<typeof import('@/lib/persistence/owner-merges')>()),
  isOwnerRetired: async () => false,
  canonicalizeStoredOwner: async (ownerId: string) => ownerId,
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/persistence/workspace-model-config', async (original) => ({
  ...(await original<typeof import('@/lib/persistence/workspace-model-config')>()),
  readWorkspaceModelConfig: async () =>
    mocks.saved && { config: mocks.saved, revision: 1, unreadableSecrets: [] },
  saveWorkspaceModelConfig: async (_pool: unknown, _owner: unknown, config: ModelConfigFile) => {
    mocks.admitted();
    mocks.saved = config;
  },
}));
vi.mock('@/lib/server/materials/extractor-wake', () => ({ wakeOwnerMaterialExtractor: () => {} }));
vi.mock('@/lib/server/generation/run/runner', () => ({ wakeGenerationRunner: () => {} }));
vi.mock('@/lib/server/generation/run/store', async (original) => ({
  ...(await original<typeof import('@/lib/server/generation/run/store')>()),
  createGenerationRun: async () => {
    mocks.admitted();
    return { id: 'run', state: 'preparing' };
  },
  findStartedGenerationRun: async () => null,
  createGenerationRunOnce: async () => {
    mocks.admitted();
    return { runId: 'run-AAAAAAAAAAAAAAAA', seq: 1, duplicate: false };
  },
  runSnapshot: () => ({ id: 'run' }),
  retryGenerationRun: async () => {
    mocks.admitted();
    return { run: { id: 'run' } };
  },
  confirmGenerationRunOutline: async () => {
    mocks.admitted();
    return { run: { id: 'run' } };
  },
}));
vi.mock('@/lib/server/generation/run/snapshot', () => ({
  readGenerationRunDetails: async (id: string) => ({ id }),
}));
vi.mock('@/lib/server/generate-classroom-job', async (original) => ({
  ...(await original<typeof import('@/lib/server/generate-classroom-job')>()),
  classroomJobView: () => ({ jobId: 'run' }),
}));
vi.mock('@/lib/server/agent-runtime/store', () => {
  const store = {
    createSession: async () => {
      mocks.admitted();
      return { id: 'session', ownerId: 'test-owner' };
    },
    getSession: async () => ({ id: 'session', ownerId: 'test-owner' }),
    postUserMessage: async () => {
      mocks.admitted();
      return { seq: 1, delivery: 'queued' };
    },
  };
  return { getAgentSessionStore: async () => store, agentSessionStoreIn: () => store };
});
vi.mock('@/lib/server/agent-runtime/session-materials', () => ({
  getSessionMaterialQueryable: async () => ({}),
  SessionMaterialBindingError: class SessionMaterialBindingError extends Error {},
}));
vi.mock('@/lib/persistence/owner-transaction', async () =>
  (await import('../helpers/owner-transaction-mock')).ownerTransactionModule(() => [
    { status: 'succeeded', locale: null },
  ]),
);
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: () => {},
}));
vi.mock('@/lib/server/agent-runtime/skills', () => ({
  inferSkillIdFromPrompt: async () => undefined,
}));
vi.mock('@/lib/server/usage-storage', () => ({ recordGenerationUsage: async () => {} }));
vi.mock('@/lib/server/ssrf-guard', async (original) => ({
  ...(await original<typeof import('@/lib/server/ssrf-guard')>()),
  validateClientBaseUrl: async () => null,
  validatePublicUrlForSSRF: async () => null,
}));

const runtime = await import('@/lib/server/model-config/runtime');
const { modelAuthorizationResponse } = await import('@/lib/server/api-response');
const { resolveSlot } = await import('@/lib/server/model-config/resolve-slot');
const { createGenerationAiCallFactory } =
  await import('@/lib/server/agent-runtime/generation-ai-call');
const { resolveAgentDriverModel } = await import('@/lib/server/agent-runtime/agent-driver-model');
const { resolveWebSearchConnection } = await import('@/lib/server/web-search-config');
const { runFailureCode } = await import('@/lib/server/generation/run/failure-code');
const { ModelAuthorizationError, deploymentAuthorizedModels } =
  await import('@/lib/server/model-config/model-authorization');
const { translateLegacyConfig } = await import('@/lib/server/model-config/legacy-config');

const providers: NonNullable<ModelConfigFile['providers']> = {
  openai: { preset: 'openai', apiKey: 'server', models: ['allowed'] },
  seedream: { preset: 'seedream', apiKey: 'server', models: ['allowed'] },
  seedance: { preset: 'seedance', apiKey: 'server', models: ['allowed'] },
  'openai-tts': { preset: 'openai-tts', apiKey: 'server', models: ['allowed'] },
  'openai-whisper': { preset: 'openai-whisper', apiKey: 'server', models: ['allowed'] },
  claude: { preset: 'claude', apiKey: 'server', models: ['allowed'] },
};
const refusal = {
  success: false,
  errorCode: 'PROVIDER_DISABLED',
  error: 'This model is not authorized for server-managed credentials',
};
const SLOT_PROVIDERS = {
  llm: 'openai',
  agent: 'openai',
  image: 'seedream',
  video: 'seedance',
  tts: 'openai-tts',
  asr: 'openai-whisper',
  webSearch: 'claude',
};

function request(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  method = 'POST',
) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
function chatBody(_model: string) {
  return {
    messages: [],
    storeState: { scenes: [] },
    config: {
      agentIds: ['teacher'],
      agentConfigs: [
        { id: 'teacher', name: 'Teacher', role: 'teacher', persona: 'Teach', allowedActions: [] },
      ],
    },
  };
}
interface RouteCase {
  path: string;
  invoke: (model: string) => Promise<Response>;
  /** Asynchronous routes admit work; synchronous routes reach the provider stub. */
  admission?: boolean;
  /** The refusal in the Runtime contract's error shape. */
  contract?: boolean;
}
const ROUTES: RouteCase[] = [
  {
    path: 'chat/pi',
    invoke: async (m) =>
      (await import('@/app/api/chat/pi/route')).POST(request('/api/chat/pi', chatBody(m))),
  },
  {
    path: 'verify-model',
    invoke: async (m) =>
      (await import('@/app/api/verify-model/route')).POST(
        request('/api/verify-model', { provider: 'openai', model: m }),
      ),
  },
  ...(['instructor', 'simulator', 'evaluate', 'open-task'] as const).map((endpoint) => ({
    path: `pbl/v2/${endpoint}`,
    invoke: async () => {
      const handlers = {
        instructor: await import('@/app/api/pbl/v2/instructor/route'),
        simulator: await import('@/app/api/pbl/v2/simulator/route'),
        evaluate: await import('@/app/api/pbl/v2/evaluate/route'),
        'open-task': await import('@/app/api/pbl/v2/open-task/route'),
      };
      return handlers[endpoint].POST(
        request(`/api/pbl/v2/${endpoint}`, {
          project: { id: 'p' },
          userMessage: 'hi',
          kind: 'final',
          phase: 'greeting',
        }),
      );
    },
  })),
  {
    path: 'quiz-grade',
    invoke: async () =>
      (await import('@/app/api/quiz-grade/route')).POST(
        request('/api/quiz-grade', { question: 'Q', userAnswer: 'A', points: 1 }),
      ),
  },
  {
    path: 'generate/image',
    invoke: async () =>
      (await import('@/app/api/generate/image/route')).POST(
        request('/api/generate/image', { prompt: 'A tree' }),
      ),
  },
  {
    path: 'verify-image-provider',
    invoke: async (m) =>
      (await import('@/app/api/verify-image-provider/route')).POST(
        request('/api/verify-image-provider', { provider: 'seedream', model: m }),
      ),
  },
  {
    path: 'generate/video',
    invoke: async () =>
      (await import('@/app/api/generate/video/route')).POST(
        request('/api/generate/video', { prompt: 'A river' }),
      ),
  },
  {
    path: 'verify-video-provider',
    invoke: async (m) =>
      (await import('@/app/api/verify-video-provider/route')).POST(
        request('/api/verify-video-provider', { provider: 'seedance', model: m }),
      ),
  },
  {
    path: 'generate/tts',
    invoke: async () =>
      (await import('@/app/api/generate/tts/route')).POST(
        request('/api/generate/tts', {
          text: 'Hello',
          audioId: 'a',
          ttsVoice: 'alloy',
        }),
      ),
  },
  {
    path: 'generate/voice',
    invoke: async () =>
      (await import('@/app/api/generate/voice/route')).POST(
        request('/api/generate/voice', {
          expectedProviderId: 'openai-tts',
          voiceId: 'voice',
          referenceAudioBase64: 'AQ==',
        }),
      ),
  },
  {
    path: 'transcription',
    invoke: async () => {
      const form = new FormData();
      form.set('audio', new File([new Uint8Array([1])], 'a.wav'));
      return (await import('@/app/api/transcription/route')).POST(
        new NextRequest('http://localhost/api/transcription', { method: 'POST', body: form }),
      );
    },
  },
  {
    path: 'generation-runs',
    admission: true,
    invoke: async () =>
      (await import('@/app/api/generation-runs/route')).POST(
        request('/api/generation-runs', { requirement: 'Teach' }),
      ),
  },
  {
    path: 'generation-runs/[id]/retry',
    admission: true,
    invoke: async () =>
      (await import('@/app/api/generation-runs/[id]/retry/route')).POST(
        request('/api/generation-runs/run-AAAAAAAAAAAAAAAA/retry', { commandId: 'command-1' }),
        { params: Promise.resolve({ id: 'run-AAAAAAAAAAAAAAAA' }) },
      ),
  },
  {
    path: 'generation-runs/[id]/confirm-outline',
    admission: true,
    invoke: async () =>
      (await import('@/app/api/generation-runs/[id]/confirm-outline/route')).POST(
        request('/api/generation-runs/run-AAAAAAAAAAAAAAAA/confirm-outline', {
          commandId: 'command-1',
          outlineRevision: 1,
        }),
        { params: Promise.resolve({ id: 'run-AAAAAAAAAAAAAAAA' }) },
      ),
  },
  {
    path: 'v1/[...path]',
    admission: true,
    contract: true,
    invoke: async () =>
      (await import('@/app/api/v1/[...path]/route')).POST(
        request('/api/v1/generations', { requirement: 'Teach' }, { 'idempotency-key': 'start' }),
      ),
  },
  {
    path: 'generate-classroom',
    admission: true,
    invoke: async () =>
      (await import('@/app/api/generate-classroom/route')).POST(
        request('/api/generate-classroom', { requirement: 'Teach' }),
      ),
  },
  {
    path: 'agent/sessions',
    admission: true,
    invoke: async () =>
      (await import('@/app/api/agent/sessions/route')).POST(
        request('/api/agent/sessions', { prompt: 'Teach' }),
      ),
  },
  {
    path: 'agent/sessions/[id]/messages',
    admission: true,
    invoke: async () =>
      (await import('@/app/api/agent/sessions/[id]/messages/route')).POST(
        request('/api/agent/sessions/session/messages', { text: 'Hi' }),
        { params: Promise.resolve({ id: 'session' }) },
      ),
  },
  {
    path: 'model-config',
    admission: true,
    invoke: async (m) =>
      (await import('@/app/api/model-config/route')).PUT(
        request(
          '/api/model-config',
          { revision: null, change: { kind: 'slots', set: { image: `seedream:${m}` } } },
          {},
          'PUT',
        ),
      ),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.saved = null;
  vi.stubEnv('DATABASE_URL', 'postgresql://test.invalid/openmaic');
  runtime.setDeploymentConfigForTests({
    layer: { source: 'deployment', config: { providers } },
    legacy: false,
    notices: [],
  });
  runtime.setWorkspaceLayerLoaderForTests(async () => ({
    source: 'workspace',
    config: {
      slots: Object.fromEntries(
        Object.entries(SLOT_PROVIDERS).map(([slot, provider]) => [
          slot,
          `${provider}:${mocks.model}`,
        ]),
      ),
    } as ModelConfigFile,
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  runtime.setDeploymentConfigForTests();
  runtime.setWorkspaceLayerLoaderForTests();
});

// The generation routes forward to the Runtime of the web server's process.
let embedded: Awaited<ReturnType<typeof startTestEmbeddedRuntime>>;
beforeAll(async () => {
  embedded = await startTestEmbeddedRuntime();
});
afterAll(() => embedded.close());

describe('server model authorization coverage matrix', () => {
  it.each(ROUTES)(
    '$path refuses unknown and unlisted models before provider access, then allows a listed model',
    async ({ invoke, admission, contract }) => {
      for (const model of ['unlisted', 'unknown-model']) {
        mocks.model = model;
        const response = await invoke(model);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual(
          contract ? { error: { code: refusal.errorCode, message: refusal.error } } : refusal,
        );
        expect(mocks.upstream).not.toHaveBeenCalled();
        expect(mocks.admitted).not.toHaveBeenCalled();
      }
      mocks.model = 'allowed';
      const response = await invoke('allowed');
      await response.text();
      expect(response.status).toBeLessThan(300);
      expect(admission ? mocks.admitted : mocks.upstream).toHaveBeenCalled();
    },
  );
  it.each(['image', 'video', 'tts', 'asr', 'webSearch', 'llm'] as const)(
    'workspace %s assignments cannot expand a deployment list',
    (slot) => {
      const providerId = SLOT_PROVIDERS[slot];
      for (const model of ['unlisted', 'allowed']) {
        const work = {
          source: 'workspace' as const,
          config: { slots: { [slot]: `${providerId}:${model}` } },
        };
        const resolve = () =>
          resolveSlot(slot, [{ source: 'deployment', config: { providers } }, work]);
        if (model === 'unlisted') expect(resolve).toThrow(ModelAuthorizationError);
        else expect(resolve()).toMatchObject({ modelId: model });
      }
    },
  );
  it.each([
    [
      'generation worker',
      async () =>
        createGenerationAiCallFactory({ ownerId: 'test-owner' })('scene-content')(
          'system',
          'prompt',
        ),
    ],
    [
      'agent runtime',
      async () => {
        await resolveAgentDriverModel('test-owner');
        mocks.upstream();
      },
    ],
    [
      'web-search model',
      async () => {
        await resolveWebSearchConnection('test-owner');
        mocks.upstream();
      },
    ],
  ] as const)('%s refuses before any upstream call', async (_name, invoke) => {
    mocks.model = 'unlisted';
    const error = await invoke().catch((error) => error);
    expect(error).toBeInstanceOf(ModelAuthorizationError);
    expect(await modelAuthorizationResponse(error)!.json()).toEqual(refusal);
    expect(runFailureCode(error)).toEqual({ errorCode: refusal.errorCode, statusCode: 403 });
    expect(mocks.upstream).not.toHaveBeenCalled();
    mocks.model = 'allowed';
    await invoke();
    expect(mocks.upstream).toHaveBeenCalled();
  });

  it.each(['image', 'video', 'tts', 'asr', 'webSearch'] as const)(
    '%s BYOK keeps arbitrary model ids usable',
    (slot) => {
      const preset = SLOT_PROVIDERS[slot];
      expect(
        resolveSlot(slot, [
          {
            source: 'workspace',
            config: {
              providers: { mine: { preset, apiKey: 'own-key' } },
              slots: { [slot]: 'mine:arbitrary' },
            },
          },
        ]),
      ).toMatchObject({ providerSource: 'workspace', modelId: 'arbitrary', apiKey: 'own-key' });
    },
  );
  it.each([
    'verify-image-provider',
    'verify-video-provider',
    'generate/tts',
    'transcription',
  ] as const)('%s saved-provider preview uses the same authorization', async (path) => {
    const invoke = async (model: string) => {
      if (path === 'verify-image-provider')
        return (await import('@/app/api/verify-image-provider/route')).POST(
          request('/api/' + path, { provider: 'seedream', model }),
        );
      if (path === 'verify-video-provider')
        return (await import('@/app/api/verify-video-provider/route')).POST(
          request('/api/' + path, { provider: 'seedance', model }),
        );
      if (path === 'generate/tts')
        return (await import('@/app/api/generate/tts/route')).POST(
          request('/api/' + path, {
            previewProvider: 'openai-tts',
            previewModel: model,
            text: 'Hi',
            audioId: 'a',
            ttsVoice: 'alloy',
          }),
        );
      const form = new FormData();
      form.set('audio', new File([new Uint8Array([1])], 'a.wav'));
      form.set('previewProvider', 'openai-whisper');
      form.set('previewModel', model);
      return (await import('@/app/api/transcription/route')).POST(
        new NextRequest('http://localhost/api/transcription', { method: 'POST', body: form }),
      );
    };
    for (const model of ['unlisted', 'unknown-model']) {
      const response = await invoke(model);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(refusal);
      expect(mocks.upstream).not.toHaveBeenCalled();
    }
    expect((await invoke('allowed')).status).toBe(200);
    expect(mocks.upstream).toHaveBeenCalled();
  });
  it.each(['llm', 'image', 'video', 'tts', 'asr', 'webSearch'] as const)(
    'workspace settings %s returns the stable 403 response',
    async (slot) => {
      const invoke = async (model: string) =>
        (await import('@/app/api/model-config/route')).PUT(
          request(
            '/api/model-config',
            {
              revision: null,
              change: { kind: 'slots', set: { [slot]: `${SLOT_PROVIDERS[slot]}:${model}` } },
            },
            {},
            'PUT',
          ),
        );
      const response = await invoke('unlisted');
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(refusal);
      expect(mocks.admitted).not.toHaveBeenCalled();
      expect((await invoke('allowed')).status).toBe(200);
      expect(mocks.admitted).toHaveBeenCalled();
    },
  );
  it('chat/pi refuses an unauthorized search model before starting the LLM stream', async () => {
    vi.stubEnv('OPENMAIC_ENABLE_PI_NATIVE_CHILD_RUNTIME', 'true');
    mocks.model = 'allowed';
    runtime.setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: { slots: { llm: 'openai:allowed', webSearch: 'claude:unlisted' } },
    }));
    const response = await (
      await import('@/app/api/chat/pi/route')
    ).POST(
      request('/api/chat/pi', {
        ...chatBody('allowed'),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(refusal);
    expect(mocks.upstream).not.toHaveBeenCalled();
  });
  it('deployment references grant only models for the matching capability', () => {
    const config: ModelConfigFile = {
      providers: { plan: { preset: 'minimax', apiKey: 'server' } },
      slots: { llm: 'plan:chat-default', tts: 'plan:speech-default' },
    };
    expect(deploymentAuthorizedModels(config, 'plan', 'chat')).toEqual(['chat-default']);
    expect(deploymentAuthorizedModels(config, 'plan', 'tts')).toEqual(['speech-default']);
  });
  it('a legacy MODEL_FALLBACK authorizes its model even without DEFAULT_MODEL', () => {
    const { config } = translateLegacyConfig(
      {
        providers: { openai: { apiKey: 'server' } },
        tts: {},
        asr: {},
        pdf: {},
        image: {},
        video: {},
        webSearch: {},
        disabled: {
          tts: new Set(),
          asr: new Set(),
          image: new Set(),
          video: new Set(),
          webSearch: new Set(),
        },
      },
      { globalFallback: 'openai:backup' },
    );
    expect(deploymentAuthorizedModels(config, 'openai')).toEqual(['backup']);
    expect(config.slots?.llm).toBeUndefined();
  });
  it.each(
    ROUTES.filter(
      (row) => row.path.startsWith('generation-runs') || row.path.startsWith('agent/sessions'),
    ),
  )(
    '$path admits a workspace narration on the model a provider-only deployment slot sends',
    async ({ invoke }) => {
      // An OpenAI-compatible gateway referenced without a model: the adapter
      // sends its fallback (#2502), which the slot therefore authorizes.
      const speech = { preset: 'openai-tts', baseUrl: 'https://tts.example/v1', apiKey: 'server' };
      runtime.setWorkspaceLayerLoaderForTests(async () => ({
        source: 'workspace',
        config: { slots: { llm: 'openai:allowed', tts: 'speech:gpt-4o-mini-tts' } },
      }));
      const deployTts = (tts: string) =>
        runtime.setDeploymentConfigForTests({
          layer: {
            source: 'deployment',
            config: { providers: { ...providers, speech }, slots: { tts } },
          },
          legacy: false,
          notices: [],
        });

      deployTts('speech');
      const admitted = await invoke('allowed');
      await admitted.text();
      expect(admitted.status).toBeLessThan(300);
      expect(mocks.admitted).toHaveBeenCalled();

      // A deployment slot that names another model grants nothing more.
      mocks.admitted.mockClear();
      deployTts('speech:kokoro');
      const refused = await invoke('allowed');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual(refusal);
      expect(mocks.admitted).not.toHaveBeenCalled();
    },
  );
  it('requires every API resolver call site to be represented in the matrix', () => {
    const pattern =
      /\b(?:getModel|resolveModel(?:FromRequest|FromHeaders)?|resolve(?:Image|Video|TTS|ASR|WebSearch)Model|resolve(?:Classroom)?WebSearch(?:Connection|Config)|webSearchConfigFromConnection|resolveMediaSlot|savedLanguageModel|savedMediaConnection|assertWorkspaceModelsAuthorized|startGenerationRun|createSession|sendMessage|requiredModelRefusal|applyModelSettingsChange|callRuntime)\(|'(?:startGeneration|confirmGenerationOutline|retryGeneration)'/;
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    const api = join(process.cwd(), 'app/api');
    const calls = walk(api)
      // `join` uses `\` on Windows; the matrix names routes with `/`.
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => file.endsWith('/route.ts') && pattern.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(api.length + 1, -'/route.ts'.length))
      .sort();
    // Document services have no request-selected model id.
    expect(calls).toEqual(
      [...ROUTES.map((row) => row.path), 'parse-pdf', 'verify-pdf-provider'].sort(),
    );
    expect(new Set(ROUTES.map((row) => row.path)).size).toBe(ROUTES.length);
  });
});
