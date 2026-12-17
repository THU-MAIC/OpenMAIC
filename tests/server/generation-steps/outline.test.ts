import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildOutlinePrompt, formatOutlineAspectRatios } from '@openmaic/generation';
import { buildPrompt, PROMPT_IDS } from '@/lib/prompts';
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
  runnableProjects: vi.fn(),
  capabilities: vi.fn(),
  resolveMediaSlot: vi.fn(),
}));

vi.mock('@/lib/server/pbl-v3/generation/verify', () => ({
  runnableProjectsAvailable: mocks.runnableProjects,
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
    mocks.runnableProjects.mockReset();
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
    expect(mocks.runnableProjects).not.toHaveBeenCalled();
    expect(mocks.streamLLM).toHaveBeenCalledOnce();
    expect(mocks.streamLLM.mock.calls[0]![0].system).toBe(
      buildOutlinePrompt(body.requirements).system,
    );
  });

  const codingRequest =
    'Create a beginner Python course with a runnable V3 programming project to build a calculator.';
  const ordinary = {
    projectTopic: 'Gardens',
    projectDescription: 'Design a garden',
    targetSkills: ['Design'],
  };
  const scenario = { ...ordinary, scenarioRoleplay: true, scenarioBrief: 'Interview' };
  const marked = { ...ordinary, recommendedMode: 'coding', projectMode: 'practice' };

  it.each([false, true])(
    'keeps the original prompts and v2 inputs for ordinary courses (interactive %s)',
    async (interactiveMode) => {
      const requirements = { ...body.requirements, interactiveMode };
      streams(
        JSON.stringify({
          outlines: [
            { type: 'slide', title: 'Intro' },
            { type: 'pbl', title: 'Garden', pblConfig: marked },
            {
              type: 'pbl',
              title: 'Roles',
              pblConfig: { ...scenario, recommendedMode: 'practice' },
            },
          ],
        }),
      );
      const events: OutlineEvent[] = [];
      const result = await generateOutlines({ ...body, requirements, model }, stepContext(events));
      const expected = interactiveMode
        ? buildPrompt(PROMPT_IDS.INTERACTIVE_OUTLINES, {
            requirement: requirements.requirement,
            pdfContent: 'None',
            availableImages: 'No images available',
            researchContext: 'None',
            hasSourceImages: false,
            imageEnabled: false,
            videoEnabled: false,
            mediaEnabled: false,
            videoAspectRatios: formatOutlineAspectRatios(undefined),
            teacherContext: '',
            userProfile: '',
          })!
        : buildOutlinePrompt(requirements);
      expect(mocks.streamLLM).toHaveBeenCalledOnce();
      expect(mocks.streamLLM.mock.calls[0]![0]).toMatchObject({
        system: expected.system,
        prompt: expected.user,
      });
      expect(mocks.runnableProjects).not.toHaveBeenCalled();
      expect(result.outlines.map((entry) => entry.pblConfig)).toStrictEqual([
        undefined,
        ordinary,
        scenario,
      ]);
      expect(JSON.stringify(events)).not.toMatch(/projectMode|recommendedMode/);
    },
  );

  const unrelated = [
    { type: 'slide', title: 'Intro', pblConfig: marked },
    { type: 'pbl', title: 'Roles', pblConfig: { ...marked, ...scenario } },
    { type: 'pbl', title: 'Garden', pblConfig: ordinary },
  ];
  const requested = {
    type: 'pbl',
    title: 'Calculator',
    pblConfig: { ...marked, projectTopic: 'Calculator' },
  };
  const course = { ...body.requirements, requirement: codingRequest };

  it.each([false, true])(
    'only offers coding on a supported, recommended project (interactive %s)',
    async (interactiveMode) => {
      mocks.runnableProjects.mockResolvedValue(true);
      streams(JSON.stringify({ outlines: [...unrelated, requested] }));
      const result = await generateOutlines(
        { ...body, model, requirements: { ...course, interactiveMode } },
        stepContext([]),
      );
      expect(mocks.streamLLM.mock.calls[0]![0].system).toContain('pblConfig.recommendedMode');
      expect(mocks.runnableProjects).toHaveBeenCalledOnce();
      expect(result.outlines.map((entry) => entry.pblConfig)).toStrictEqual([
        ordinary,
        scenario,
        ordinary,
        { ...ordinary, projectTopic: 'Calculator', recommendedMode: 'coding' },
      ]);
    },
  );

  const appPage = {
    type: 'pbl',
    title: '项目实战：编程作品',
    description: '学生完成一个可运行的小游戏，输入问题并选择数量。',
    pblConfig: {
      projectTopic: '互动游戏',
      projectDescription: '用 Python 制作浏览器小游戏。离线时使用本地规则，外部接口仅作扩展。',
      targetSkills: ['Python', '条件判断'],
    },
  };

  it.each([
    ['做一门课，带一个 V3 项目', 'practice'],
    ['教我学习 Python 列表', undefined],
    ['教我从零开发一个可交互的小游戏', undefined],
    ['入门 Python', 'coding'],
    ['用例子教我随机数', undefined],
  ])(
    'recognizes the planned product even when the request or mode is implicit (%s)',
    async (requirement, recommendedMode) => {
      mocks.runnableProjects.mockResolvedValue(true);
      const page = { ...appPage, pblConfig: { ...appPage.pblConfig, recommendedMode } };
      streams(JSON.stringify({ outlines: [...unrelated, page] }));
      const events: OutlineEvent[] = [];
      const requirements = { ...body.requirements, requirement };
      const result = await generateOutlines({ ...body, model, requirements }, stepContext(events));
      expect(mocks.streamLLM).toHaveBeenCalledOnce();
      expect(mocks.runnableProjects).toHaveBeenCalledOnce();
      expect(result.outlines.slice(0, 3).map((o) => o.pblConfig)).toStrictEqual([
        ordinary,
        scenario,
        ordinary,
      ]);
      const selected = { ...appPage.pblConfig, recommendedMode: 'coding' };
      const product = { title: '编程作品', pblConfig: selected };
      expect(result.outlines.at(-1)).toMatchObject(product);
      expect(events.at(-1)).toMatchObject({ type: 'outline', data: product });
      if (requirement === '教我学习 Python 列表') {
        expect(mocks.streamLLM.mock.calls[0]![0].system).toBe(
          buildOutlinePrompt(requirements).system,
        );
      }
    },
  );

  it.each([
    '只要普通项目，Python 编程知识',
    '创建一个 Python V2 项目',
    'Python 编程课，不要项目',
    '用 Django 编写游戏项目',
    '用 Python 项目做情景模拟',
    '讲解 Python 基础，结课只需阅读现成程序并口头讲解，无需动手开发',
  ])(
    'respects an explicit exclusion even if the planner suggests coding (%s)',
    async (requirement) => {
      streams(
        JSON.stringify({
          outlines: [
            { ...appPage, pblConfig: { ...appPage.pblConfig, recommendedMode: 'coding' } },
          ],
        }),
      );
      const result = await generateOutlines(
        { ...body, model, requirements: { ...body.requirements, requirement } },
        stepContext([]),
      );
      expect(mocks.runnableProjects).not.toHaveBeenCalled();
      expect(result.outlines[0]?.pblConfig).toStrictEqual(appPage.pblConfig);
    },
  );

  it.each([
    '先讨论游戏策划案，最后做一个 V3 编程项目，用 Python 实现网页计算器',
    'Python 入门，做一个编程项目，先讲解项目需求，然后制作一个计算器',
    '先分析报告，再做一个 V3 编程项目，实现网页计算器',
    '第一节做角色扮演模拟客户需求，第二节用 Python 实现网页计算器',
    '先讲 AI 生成内容的原理，最后用 Python 实现可运行的网页计算器',
  ])('uses the actual deliverable in a mixed course (%s)', async (requirement) => {
    vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
    try {
      mocks.runnableProjects.mockResolvedValue(true);
      const activity = (description: string) => ({
        type: 'pbl',
        title: 'Python',
        description,
        pblConfig: { ...marked, projectTopic: 'Calculator', projectDescription: description },
      });
      streams(
        JSON.stringify({
          outlines: [
            activity('阅读 Python 计算器示例，分组解释其实现原理，口头分享'),
            activity('用 Python 标准库实现一个可运行的网页计算器'),
          ],
        }),
      );
      const result = await generateOutlines(
        { ...body, model, requirements: { ...body.requirements, requirement } },
        stepContext([]),
      );
      expect(result.outlines.map((p) => p.pblConfig?.recommendedMode)).toEqual([
        undefined,
        'coding',
      ]);
      expect(mocks.streamLLM).toHaveBeenCalledOnce();
      expect(mocks.runnableProjects).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([true, false])(
    'only offers live AI products with a configured project model (%s)',
    async (enabled) => {
      vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', enabled ? 'test-project-model' : undefined);
      try {
        mocks.runnableProjects.mockResolvedValue(true);
        const requirement =
          '初学者 Python 编程课，需要 V3 编程项目，做一个小游戏，可以调用 AI 分析结果';
        streams(JSON.stringify({ outlines: [...unrelated, appPage] }));
        const result = await generateOutlines(
          { ...body, model, requirements: { ...body.requirements, requirement } },
          stepContext([]),
        );
        expect(mocks.streamLLM).toHaveBeenCalledOnce();
        expect(mocks.runnableProjects).toHaveBeenCalledOnce();
        expect(result.outlines.slice(0, 3).map((o) => o.pblConfig)).toStrictEqual([
          ordinary,
          scenario,
          ordinary,
        ]);
        expect(result.outlines.at(-1)?.pblConfig).toStrictEqual(
          enabled ? { ...appPage.pblConfig, recommendedMode: 'coding' } : appPage.pblConfig,
        );
        expect(result.outlines.at(-1)?.title).toBe(enabled ? '编程作品' : appPage.title);
        if (enabled) expect(mocks.streamLLM.mock.calls[0]![0].system).toContain('live AI action');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('uses a product title only for newly recommended coding pages', async () => {
    mocks.runnableProjects.mockResolvedValue(true);
    const titles = [
      '项目实战：记分器',
      '记分器（项目实战）',
      '【项目实战：记分器】',
      '记分器（Python项目实战）',
      '项目实战',
      '制作记分器',
    ];
    const pages = titles.map((title) => ({ ...appPage, title }));
    const practice = { type: 'pbl', title: titles[0], pblConfig: ordinary };
    streams(JSON.stringify({ outlines: [...pages, practice] }));
    const events: OutlineEvent[] = [];
    const result = await generateOutlines(
      { ...body, model, requirements: course },
      stepContext(events),
    );
    const expected = [
      '记分器',
      '记分器',
      '【记分器】',
      '记分器（Python）',
      appPage.pblConfig.projectTopic,
      '制作记分器',
      titles[0],
    ];
    expect(result.outlines.map((o) => o.title)).toEqual(expected);
    expect(events.flatMap((event) => (event.type === 'outline' ? [event.data.title] : []))).toEqual(
      expected,
    );
    expect(result.outlines.at(-1)?.pblConfig).toStrictEqual(ordinary);
  });

  it('keeps an offline product available alongside a separate AI product', async () => {
    vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
    try {
      mocks.runnableProjects.mockResolvedValue(true);
      const requirement = '先用 Python 做计算器，再做一个能调用 AI 的简历点评工具';
      const outlines = ['用 Python 做一个计算器', '用 Python 开发一个 AI 简历点评工具'].map(
        (title) => ({
          type: 'pbl',
          title,
          description: title,
          pblConfig: { ...marked, projectTopic: title, projectDescription: title },
        }),
      );
      streams(JSON.stringify({ outlines }));
      const result = await generateOutlines(
        { ...body, model, requirements: { ...body.requirements, requirement } },
        stepContext([]),
      );
      expect(result.outlines.map((p) => p.pblConfig?.recommendedMode)).toEqual([
        'coding',
        undefined,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves an explicit practice recommendation, a design and a discussion on the original path', async () => {
    const pages = [
      {
        ...appPage,
        pblConfig: {
          ...ordinary,
          projectDescription: 'Develop a game with an installed library',
          recommendedMode: 'practice',
        },
      },
      { type: 'pbl', title: '设计方案', description: '只提交一份网页原型', pblConfig: ordinary },
      {
        type: 'pbl',
        title: '复盘讨论',
        description: '分析现有的 Python 代码，写一份报告',
        pblConfig: ordinary,
      },
    ];
    streams(JSON.stringify({ outlines: pages }));
    const result = await generateOutlines(
      { ...body, model, requirements: course },
      stepContext([]),
    );
    expect(result.outlines.map((o) => o.pblConfig)).toStrictEqual([
      { ...ordinary, projectDescription: 'Develop a game with an installed library' },
      ordinary,
      ordinary,
    ]);
    expect(mocks.runnableProjects).not.toHaveBeenCalled();
  });

  it('never probes capabilities for unrelated pages, even in a programming course', async () => {
    streams(JSON.stringify({ outlines: unrelated }));
    await generateOutlines({ ...body, model, requirements: course }, stepContext([]));
    expect(mocks.runnableProjects).not.toHaveBeenCalled();
  });

  it('keeps the ordinary project shape when no runnable environment is available', async () => {
    mocks.runnableProjects.mockResolvedValue(false);
    streams(JSON.stringify({ outlines: [requested] }));
    const result = await generateOutlines(
      { ...body, model, requirements: course },
      stepContext([]),
    );
    expect(mocks.runnableProjects).toHaveBeenCalledOnce();
    expect(result.outlines[0]!.pblConfig).toStrictEqual({
      ...ordinary,
      projectTopic: 'Calculator',
    });
  });

  it('leaves the vocational task engine on its own prompt and scene types', async () => {
    vi.stubEnv('OPENMAIC_ENABLE_VOCATIONAL', 'true');
    try {
      streams(JSON.stringify({ outlines: [requested] }));
      const result = await generateOutlines(
        { ...body, model, requirements: { ...course, taskEngineMode: true } },
        stepContext([]),
      );
      expect(result.taskEngineMode).toBe(true);
      expect(result.outlines[0]!.type).toBe('slide');
      expect(mocks.streamLLM.mock.calls[0]![0].system).not.toContain('recommendedMode');
      expect(mocks.runnableProjects).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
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
