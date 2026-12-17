import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StepAbortedError } from '@/lib/server/generation/steps/context';
import {
  generateOutlines,
  OutlineGenerationError,
  type OutlineEvent,
  type OutlineInput,
} from '@/lib/server/generation/steps/outline';

import { fakeModel, testLogger } from './helpers';

const mocks = vi.hoisted(() => ({
  streamLLM: vi.fn(),
  capabilities: vi.fn(),
  resolveMediaSlot: vi.fn(),
}));

vi.mock('@/lib/ai/llm', () => ({ streamLLM: mocks.streamLLM }));
vi.mock('@/lib/server/generation-capabilities', () => ({
  resolveServerGenerationCapabilities: mocks.capabilities,
}));
vi.mock('@/lib/server/model-config/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/model-config/media')>()),
  resolveMediaSlot: mocks.resolveMediaSlot,
}));

const model = fakeModel();

const body: Omit<OutlineInput, 'model'> = {
  requirements: { requirement: 'Teach fractions to ten-year-olds' } as OutlineInput['requirements'],
  pdfText: '',
  pdfImages: [],
  imageMapping: {},
  researchContext: '',
};

const OUTLINE_TEXT = JSON.stringify({
  languageDirective: 'Teach in English.',
  courseTitle: 'Fractions',
  outlines: [
    { id: 'o1', type: 'slide', title: 'Halves', description: 'd', keyPoints: ['a'] },
    { id: 'o2', type: 'quiz', title: 'Check', description: 'd', keyPoints: ['b'] },
  ],
});

/** Each stream call answers the next text in turn (the last one repeats). */
function streams(...texts: string[]) {
  let call = 0;
  mocks.streamLLM.mockImplementation(() => {
    const text = texts[Math.min(call++, texts.length - 1)]!;
    return {
      fullStream: (async function* () {
        // Split the answer so the outlines are parsed incrementally.
        const middle = Math.floor(text.length / 2);
        for (const chunk of [text.slice(0, middle), text.slice(middle)]) {
          if (chunk) yield { type: 'text-delta', text: chunk };
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    };
  });
}

function stepContext(events: OutlineEvent[], signal?: AbortSignal) {
  return {
    log: testLogger(),
    signal,
    emit: (event: OutlineEvent) => events.push(event),
    workspaceId: null,
    resolveVisionImages: async (images: readonly { id: string; src: string }[]) => [...images],
  };
}

describe('outline step', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.streamLLM.mockReset();
    mocks.capabilities.mockReset();
    mocks.resolveMediaSlot.mockReset();
    mocks.resolveMediaSlot.mockRejectedValue(new Error('no video slot in this test'));
    mocks.capabilities.mockResolvedValue({
      webSearch: false,
      imageGeneration: false,
      videoGeneration: false,
      tts: false,
    });
  });

  it('reports the directive, the title and each outline as the model writes them', async () => {
    streams(OUTLINE_TEXT);
    const events: OutlineEvent[] = [];
    const result = await generateOutlines({ ...body, model }, stepContext(events));

    expect(events.map((event) => event.type)).toEqual([
      'languageDirective',
      'courseTitle',
      'outline',
      'outline',
    ]);
    expect(result).toMatchObject({
      languageDirective: 'Teach in English.',
      courseTitle: 'Fractions',
      taskEngineMode: false,
      outlines: [
        { id: 'o1', order: 1, title: 'Halves' },
        { id: 'o2', order: 2, title: 'Check' },
      ],
    });
    expect(mocks.capabilities).toHaveBeenCalledWith(null);
  });

  it('leaves legacy role play unmarked and never lets the planner pin a coding choice', async () => {
    const legacy = { projectTopic: 'Gardens', scenarioRoleplay: true, scenarioBrief: 'Interview' };
    streams(
      JSON.stringify({
        outlines: [
          { id: 'a', type: 'pbl', title: 'Garden', pblConfig: legacy },
          {
            id: 'b',
            type: 'pbl',
            title: 'Roles',
            pblConfig: { ...legacy, recommendedMode: 'coding', projectMode: 'coding' },
          },
        ],
      }),
    );
    const result = await generateOutlines({ ...body, model }, stepContext([]));
    expect(result.outlines.map((entry) => entry.pblConfig)).toEqual([
      legacy,
      { ...legacy, recommendedMode: 'practice' },
    ]);
  });

  it('retries an empty answer, reporting each retry, and then fails with the last error', async () => {
    streams('');
    const events: OutlineEvent[] = [];
    await expect(generateOutlines({ ...body, model }, stepContext(events))).rejects.toThrow(
      new OutlineGenerationError('LLM returned empty response'),
    );
    expect(mocks.streamLLM).toHaveBeenCalledTimes(3);
    expect(events).toEqual([
      { type: 'retry', attempt: 1, maxAttempts: 3 },
      { type: 'retry', attempt: 2, maxAttempts: 3 },
    ]);
  });

  it('recovers on a retry after an empty answer', async () => {
    streams('', OUTLINE_TEXT);
    const events: OutlineEvent[] = [];
    const result = await generateOutlines({ ...body, model }, stepContext(events));
    expect(events[0]).toEqual({ type: 'retry', attempt: 1, maxAttempts: 3 });
    expect(result.outlines).toHaveLength(2);
  });

  it('stops without retrying once the caller goes away', async () => {
    const controller = new AbortController();
    controller.abort();
    streams(OUTLINE_TEXT);
    await expect(
      generateOutlines({ ...body, model }, stepContext([], controller.signal)),
    ).rejects.toBeInstanceOf(StepAbortedError);
    expect(mocks.streamLLM).toHaveBeenCalledTimes(1);
  });

  it('keeps media out of the prompt when the caller opts out, whatever the slots offer', async () => {
    mocks.capabilities.mockResolvedValue({
      webSearch: false,
      imageGeneration: true,
      videoGeneration: true,
      tts: false,
    });
    streams(OUTLINE_TEXT);
    await generateOutlines({ ...body, model }, stepContext([]));
    const offered = (mocks.streamLLM.mock.calls[0]![0] as { system: string }).system;

    mocks.streamLLM.mockClear();
    streams(OUTLINE_TEXT);
    await generateOutlines(
      { ...body, model, allowImageGeneration: false, allowVideoGeneration: false },
      stepContext([]),
    );
    const optedOut = (mocks.streamLLM.mock.calls[0]![0] as { system: string }).system;
    expect(optedOut).not.toEqual(offered);
  });
  describe('video aspect ratios', () => {
    const videoOn = {
      webSearch: false,
      imageGeneration: false,
      videoGeneration: true,
      tts: false,
    };
    const slot = (providerId: string, modelId?: string) => ({
      providerId,
      ...(modelId ? { modelId } : {}),
      apiKey: 'k',
      managed: false,
      userEndpoint: false,
      origin: 'configuration' as const,
    });
    /** The ratio list the video instructions offer, from the prompt the model got. */
    async function offeredRatios(input: Partial<OutlineInput> = {}) {
      mocks.streamLLM.mockClear();
      streams(OUTLINE_TEXT);
      const ctx = stepContext([]);
      await generateOutlines({ ...body, model, ...input }, ctx);
      const system = (mocks.streamLLM.mock.calls[0]![0] as { system: string }).system;
      expect(system).not.toContain('{{videoAspectRatios}}');
      return { line: system.match(/`aspectRatio` \(one of ([^;]*);/)?.[1], ctx };
    }

    beforeEach(() => {
      mocks.capabilities.mockResolvedValue(videoOn);
    });

    it("offers only the ratios the slot's model accepts", async () => {
      mocks.resolveMediaSlot.mockResolvedValue(slot('kling', 'kling-v2-6'));
      expect((await offeredRatios()).line).toBe('"16:9", "1:1", "9:16"');
      expect(mocks.resolveMediaSlot).toHaveBeenCalledWith('video', { workspaceId: null });
    });

    it('offers all four for a model that accepts them, a slot without a model included', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(slot('seedance', 'doubao-seedance-2-0-fast-260128'));
      expect((await offeredRatios()).line).toBe('"16:9", "4:3", "1:1", "9:16"');
      mocks.resolveMediaSlot.mockResolvedValue(slot('seedance'));
      expect((await offeredRatios()).line).toBe('"16:9", "4:3", "1:1", "9:16"');
      // Grok takes 4:3 too, and offers none of its other ratios to the outline.
      mocks.resolveMediaSlot.mockResolvedValue(slot('grok-video'));
      expect((await offeredRatios()).line).toBe('"16:9", "4:3", "1:1", "9:16"');
    });

    it('offers all four, and still plans the course, when the slot cannot be read', async () => {
      mocks.resolveMediaSlot.mockRejectedValue(new Error('slot lookup failed'));
      const { line, ctx } = await offeredRatios();
      expect(line).toBe('"16:9", "4:3", "1:1", "9:16"');
      expect(ctx.log.warn).toHaveBeenCalled();
    });

    it('fills the ratios into the interactive-mode prompt too', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(slot('kling'));
      const { line } = await offeredRatios({
        requirements: { ...body.requirements, interactiveMode: true },
      });
      expect(line).toBe('"16:9", "1:1", "9:16"');
    });

    it('does not read the slot when video is off', async () => {
      mocks.capabilities.mockResolvedValue({ ...videoOn, videoGeneration: false });
      streams(OUTLINE_TEXT);
      await generateOutlines({ ...body, model }, stepContext([]));
      expect(mocks.resolveMediaSlot).not.toHaveBeenCalled();
    });
  });
});
