import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildCourseAudioAndDeckTools } from '@/lib/server/agent-runtime/course-edit/tools';
import type { CourseDocument, CourseStore } from '@/lib/server/agent-runtime/course-tools';
import { synthesizeSceneNarration } from '@/lib/server/agent-runtime/scene-tts';
import type { Scene } from '@/lib/types/stage';

const mocks = vi.hoisted(() => ({
  providers: vi.fn(),
  persist: vi.fn(),
  fetch: vi.fn(),
}));

// The provider adapters now issue requests through undici's fetch (with a
// pinned dispatcher) rather than the Next-patched global, so the hung transport
// stands in for undici.
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: mocks.fetch };
});

vi.mock('@/lib/server/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/provider-config')>()),
  resolveTTSModel: () => '',
}));
// The tts slot resolves to a managed OpenAI TTS provider at a gateway.
vi.mock('@/lib/server/model-config/media', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/media')>()),
  serverMediaConnection: async () => mocks.providers(),
}));

vi.mock('@/lib/server/store-generated-asset', () => ({
  storeGeneratedAssetOrThrow: mocks.persist,
}));

const scene = {
  id: 'scene-a',
  stageId: 'stage-a',
  order: 1,
  title: 'A',
  type: 'slide',
  content: { type: 'slide' },
  actions: [{ id: 'speech-a', type: 'speech', text: 'Hello' }],
} as Scene;

/**
 * A provider transport that never settles on its own: it only rejects when the
 * request's AbortSignal aborts (the per-request timeout or the caller's
 * cancel), which is exactly how a real hung fetch behaves once the request
 * carries the signal. Records every request signal so tests can assert the
 * underlying request was actually aborted.
 */
function hungTransport(captured: AbortSignal[]) {
  mocks.fetch.mockImplementation(async (_input, init) => {
    const signal = (init as RequestInit | undefined)?.signal;
    if (signal) captured.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) reject(signal.reason);
      else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  return mocks.fetch;
}

function makeStore(doc: CourseDocument | null): CourseStore {
  return {
    loadDocument: vi.fn(async () => doc),
    putScene: vi.fn(async () => {}),
    saveDocument: vi.fn(async () => {}),
  } as unknown as CourseStore;
}

function courseDoc(): CourseDocument {
  return {
    stage: { id: 'stage-a', name: 'A', generatedAgentConfigs: [] },
    scenes: [structuredClone(scene)],
  } as unknown as CourseDocument;
}

describe('TTS abort propagation and per-request timeout', () => {
  beforeEach(() => {
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            'openai-tts': { preset: 'openai-tts', apiKey: 'sk-test', models: ['gpt-4o-mini-tts'] },
          },
        },
      },
      legacy: false,
      notices: [],
    });
    mocks.providers.mockReset();
    mocks.persist.mockReset();
    mocks.fetch.mockReset();
    mocks.providers.mockReturnValue({
      providerId: 'openai-tts',
      apiKey: 'sk-test',
      baseUrl: 'https://gw.example.com/v1',
      managed: true,
      userEndpoint: false,
      origin: 'configuration',
    });
    mocks.persist.mockResolvedValue('ast_speech');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('degrades the line into the failed list when the provider times out on every retry', async () => {
    const previous = process.env.TTS_REQUEST_TIMEOUT_MS;
    process.env.TTS_REQUEST_TIMEOUT_MS = '80';
    const captured: AbortSignal[] = [];
    hungTransport(captured);
    try {
      // A zero budget makes every retry sleep throw immediately (budget
      // exceeded), so the test completes without real wall-clock waits.
      const summary = await synthesizeSceneNarration({
        scene: structuredClone(scene),
        force: false,
        ownerId: 'user:alice',
        budgetMs: 0,
        sleep: async () => {},
      });

      // The speech line stays silent but the tool call succeeds: the course
      // publishes with that line unvoiced instead of wedging the session.
      expect(summary.available).toBe(true);
      expect(summary.generated).toBe(0);
      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0]?.id).toBe('speech-a');
      expect(mocks.persist).not.toHaveBeenCalled();
      // At least one provider request was attempted and aborted.
      expect(captured.length).toBeGreaterThanOrEqual(1);
      expect(captured[0]?.aborted).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.TTS_REQUEST_TIMEOUT_MS;
      else process.env.TTS_REQUEST_TIMEOUT_MS = previous;
      mocks.fetch.mockReset();
    }
  });

  it('aborts the in-flight provider request and rejects when the caller signal aborts', async () => {
    const captured: AbortSignal[] = [];
    hungTransport(captured);
    const controller = new AbortController();

    const promise = synthesizeSceneNarration({
      scene: structuredClone(scene),
      force: false,
      ownerId: 'user:alice',
      signal: controller.signal,
    });

    // Wait until the provider request is actually in flight, then cancel.
    await vi.waitFor(() => expect(captured).toHaveLength(1));
    controller.abort();

    await expect(promise).rejects.toThrow(/aborted/i);
    expect(captured[0]?.aborted).toBe(true);
    expect(mocks.persist).not.toHaveBeenCalled();
    mocks.fetch.mockReset();
  });

  it('generate_tts returns the interrupted shape when cancelled mid-synthesis', async () => {
    const captured: AbortSignal[] = [];
    hungTransport(captured);
    const store = makeStore(courseDoc());
    const tools = buildCourseAudioAndDeckTools({
      ownerId: 'user:alice',
      store,
      onCheckpoint: vi.fn(),
    } as never);
    const generateTts = tools.find((tool) => tool.name === 'generate_tts');
    if (!generateTts) throw new Error('generate_tts not registered');

    const controller = new AbortController();
    const promise = generateTts.execute(
      'call-1',
      { stageId: 'stage-a', order: 1 } as never,
      controller.signal,
    );

    await vi.waitFor(() => expect(captured).toHaveLength(1));
    controller.abort();

    // The tool call does not hang and does not report success: it surfaces the
    // interrupted shape, which pi turns into the error tool result the runner
    // persists as "This tool call was interrupted".
    await expect(promise).rejects.toThrow(/aborted/i);
    expect(captured[0]?.aborted).toBe(true);
    mocks.fetch.mockReset();
  });
});
