import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createLogger } from '@/lib/logger';
import type { UserRequirements } from '@/lib/types/generation';

const streamLLMMock = vi.hoisted(() => vi.fn());
const resolveModelMock = vi.hoisted(() => vi.fn());
const VOCATIONAL_FLAG = 'OPENMAIC_ENABLE_VOCATIONAL';
let originalVocationalFlag: string | undefined;

vi.mock('@/lib/ai/llm', () => ({
  streamLLM: streamLLMMock,
}));

/**
 * Generate the outlines as a run does, with the stubbed model, and return what
 * the step reported followed by its result (`done`) or its failure (`error`).
 */
async function outlineEvents(requirements: Record<string, unknown>) {
  const { generateOutlines } = await import('@/lib/server/generation/steps/outline');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read event fields freely
  const events: any[] = [];
  try {
    const result = await generateOutlines(
      {
        requirements: requirements as unknown as UserRequirements,
        pdfText: '',
        pdfImages: [],
        imageMapping: {},
        researchContext: '',
        model: await resolveModelMock(),
      },
      {
        log: createLogger('Outline'),
        workspaceId: null,
        resolveVisionImages: async (images) => [...images],
        emit: (event) => events.push(event),
      },
    );
    events.push({ type: 'done', ...result });
  } catch (error) {
    events.push({ type: 'error', error: error instanceof Error ? error.message : String(error) });
  }
  return events;
}

describe('task-engine outline step', () => {
  beforeEach(() => {
    originalVocationalFlag = process.env[VOCATIONAL_FLAG];
    delete process.env[VOCATIONAL_FLAG];
  });

  afterEach(() => {
    if (originalVocationalFlag === undefined) {
      delete process.env[VOCATIONAL_FLAG];
    } else {
      process.env[VOCATIONAL_FLAG] = originalVocationalFlag;
    }
  });

  test('ignores taskEngineMode and falls back to the interactive prompt even when legacy env var is set', async () => {
    vi.resetModules();
    streamLLMMock.mockReset();
    resolveModelMock.mockReset();
    process.env[VOCATIONAL_FLAG] = 'true';

    resolveModelMock.mockResolvedValue({
      model: { provider: 'glm.chat', modelId: 'glm-5.1' },
      modelInfo: { outputWindow: 4096, capabilities: {} },
      modelString: 'glm:glm-5.1',
      providerId: 'glm',
      modelId: 'glm-5.1',
      thinkingConfig: undefined,
    });

    streamLLMMock.mockReturnValue({
      fullStream: (async function* () {
        for await (const delta of (async function* () {
          yield JSON.stringify({
            languageDirective: 'Teach in English.',
            outlines: [
              {
                id: 'scene_1',
                type: 'interactive',
                title: 'Interactive Scene',
                description: 'Explore a concept.',
                keyPoints: ['Explore'],
                order: 1,
                widgetType: 'simulation',
                widgetOutline: { concept: 'motion', keyVariables: ['speed'] },
              },
            ],
          });
        })()) {
          yield { type: 'text-delta', text: delta };
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    });

    const events = await outlineEvents({
      requirement: 'Teach motion with interaction',
      interactiveMode: true,
      taskEngineMode: true,
    });

    const promptParams = streamLLMMock.mock.calls[0][0] as { system: string; prompt: string };
    expect(promptParams.system).toContain('Interactive Mode Outline Generator');
    expect(promptParams.system).not.toContain('Task Engine Outline Generator');

    const done = events.find((event) => event.type === 'done');
    expect(done).toBeDefined();
    expect(done.taskEngineMode).toBe(false);
  });

  test('sanitizes procedural-skill outlines when taskEngineMode is disabled', async () => {
    vi.resetModules();
    streamLLMMock.mockReset();
    resolveModelMock.mockReset();

    resolveModelMock.mockResolvedValue({
      model: { provider: 'glm.chat', modelId: 'glm-5.1' },
      modelInfo: { outputWindow: 4096, capabilities: {} },
      modelString: 'glm:glm-5.1',
      providerId: 'glm',
      modelId: 'glm-5.1',
      thinkingConfig: undefined,
    });

    streamLLMMock.mockReturnValue({
      fullStream: (async function* () {
        for await (const delta of (async function* () {
          yield JSON.stringify({
            languageDirective: 'Teach in English.',
            outlines: [
              {
                id: 'scene_1',
                type: 'interactive',
                title: 'Operation Process',
                description: 'A model mistakenly emitted the gated widget type.',
                keyPoints: ['Step A', 'Step B'],
                order: 1,
                widgetType: 'procedural-skill',
                widgetOutline: {
                  procedureType: 'inspection',
                  task: 'Inspect the device',
                  tools: ['checklist'],
                  steps: ['Check A', 'Check B'],
                  successCriteria: ['Complete'],
                },
              },
            ],
          });
        })()) {
          yield { type: 'text-delta', text: delta };
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    });

    const events = await outlineEvents({
      requirement: 'Teach a process interactively',
      interactiveMode: true,
    });

    const done = events.find((event) => event.type === 'done');
    expect(done).toBeDefined();
    expect(done.outlines[0]).toMatchObject({
      type: 'interactive',
      widgetType: 'diagram',
    });
    expect(done.outlines[0].description).toContain('process or structure diagram');
    expect(done.outlines[0].widgetOutline.diagramType).toBeUndefined();
    expect(done.outlines[0].widgetOutline.nodeCount).toBeUndefined();
    expect(done.outlines[0].widgetOutline.procedureType).toBeUndefined();
    expect(done.outlines[0].widgetOutline.task).toBeUndefined();
    expect(done.outlines[0].widgetOutline.tools).toBeUndefined();
    expect(done.outlines[0].widgetOutline.steps).toBeUndefined();
    expect(done.outlines[0].widgetOutline.successCriteria).toBeUndefined();
  });

  test('preserves model-authored scenario PBL subtype through streamed outlines', async () => {
    vi.resetModules();
    streamLLMMock.mockReset();
    resolveModelMock.mockReset();

    resolveModelMock.mockResolvedValue({
      model: { provider: 'glm.chat', modelId: 'glm-5.1' },
      modelInfo: { outputWindow: 4096, capabilities: {} },
      modelString: 'glm:glm-5.1',
      providerId: 'glm',
      modelId: 'glm-5.1',
      thinkingConfig: undefined,
    });

    streamLLMMock.mockReturnValue({
      fullStream: (async function* () {
        for await (const delta of (async function* () {
          yield JSON.stringify({
            languageDirective: '用中文授课。',
            outlines: [
              {
                id: 'scene_pbl',
                type: 'pbl',
                title: '同理沟通练习',
                description: '练习安慰压力很大的朋友。',
                keyPoints: ['倾听', '回应'],
                order: 1,
                pblConfig: {
                  projectTopic: '同理沟通练习',
                  projectDescription: '练习安慰压力很大的朋友。',
                  targetSkills: ['倾听', '回应'],
                  issueCount: 2,
                  scenarioRoleplay: true,
                  scenarioBrief: '朋友压力很大，学习者练习倾听和支持。',
                },
              },
            ],
          });
        })()) {
          yield { type: 'text-delta', text: delta };
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    });

    const events = await outlineEvents({
      requirement: '生成一个情景模拟 PBL，练习安慰压力很大的朋友',
    });

    const outline = events.find((event) => event.type === 'outline');
    const done = events.find((event) => event.type === 'done');

    expect(outline).toBeDefined();
    expect(done).toBeDefined();
    expect(outline?.data.pblConfig.scenarioRoleplay).toBe(true);
    expect(done?.outlines[0].pblConfig.scenarioRoleplay).toBe(true);
    expect(done?.outlines[0].pblConfig.scenarioBrief).toContain('朋友压力很大');
  });

  test('ensures streamed outline ids are unique', async () => {
    vi.resetModules();
    streamLLMMock.mockReset();
    resolveModelMock.mockReset();

    resolveModelMock.mockResolvedValue({
      model: { provider: 'glm.chat', modelId: 'glm-5.1' },
      modelInfo: { outputWindow: 4096, capabilities: {} },
      modelString: 'glm:glm-5.1',
      providerId: 'glm',
      modelId: 'glm-5.1',
      thinkingConfig: undefined,
    });

    streamLLMMock.mockReturnValue({
      fullStream: (async function* () {
        for await (const delta of (async function* () {
          yield JSON.stringify({
            languageDirective: 'Teach in English.',
            outlines: [
              {
                id: 'scene_4',
                type: 'slide',
                title: 'First Scene',
                description: 'First scene.',
                keyPoints: ['A'],
                order: 1,
              },
              {
                id: 'scene_4',
                type: 'slide',
                title: 'Second Scene',
                description: 'Second scene.',
                keyPoints: ['B'],
                order: 2,
              },
            ],
          });
        })()) {
          yield { type: 'text-delta', text: delta };
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    });

    const events = await outlineEvents({
      requirement: 'Teach a topic',
    });

    const done = events.find((event) => event.type === 'done');
    expect(done).toBeDefined();
    const ids = done.outlines.map((outline: { id: string }) => outline.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe('scene_4');
    expect(ids[1]).not.toBe('scene_4');
  });
});
