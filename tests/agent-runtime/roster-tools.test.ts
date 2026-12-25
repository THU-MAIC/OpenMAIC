/**
 * Classroom roster tools: `set_roster` and `list_voices`.
 *
 * `generate_roster` is retired from the agent toolset (the model writes the
 * roster itself), so this file pins the surviving surface:
 *  - set_roster: explicit roster (user-settled) written to
 *    `stage.generatedAgentConfigs` with ids minted when omitted, voice binding
 *    parsed from `providerId::voiceId`, and the exactly-1-teacher /
 *    at-least-2-agents validation;
 *  - voice bindings validated against the deployment's actual voice catalog
 *    (an unknown voice, an unserved provider, or a keyless provider is
 *    refused; a voice registered THIS session by register_voice is accepted);
 *  - the explicit `excludeFromAgentVoiceCatalog` flag keeping paid showcase
 *    presets out of list_voices even when the provider is served AND keyed;
 *  - allowlist carries set_roster / list_voices and NOT the retired
 *    generate_roster.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';

import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { GeneratedAgentConfig } from '@openmaic/dsl';

import {
  buildRosterTools,
  ROSTER_TOOL_NAMES,
  ROSTER_TOOLS_PROMPT,
  type CourseDocument,
  type CourseStore,
} from '@/lib/server/agent-runtime/roster-tools';
import { withOwnerStageAuthorization } from '@/lib/server/agent-runtime/course-tools';

const mocks = vi.hoisted(() => ({
  enabledServerTTSProviderIds: vi.fn(),
  resolveTTSApiKey: vi.fn(),
  listAccountVoices: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/lib/server/audio/account-voices', () => ({
  listAccountVoicesForConnection: mocks.listAccountVoices,
}));

vi.mock('@/lib/server/provider-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/provider-config')>();
  return {
    ...actual,
    enabledServerTTSProviderIds: mocks.enabledServerTTSProviderIds,
    resolveTTSApiKey: mocks.resolveTTSApiKey,
  };
});

/** The tts slot as the mocked server listing describes it (first enabled provider). */
function ttsFromMocks() {
  const [providerId] = (mocks.enabledServerTTSProviderIds() as string[] | undefined) ?? [];
  if (!providerId) return null;
  const apiKey = mocks.resolveTTSApiKey(providerId) as string | undefined;
  const baseUrl = (
    mocks as { resolveTTSBaseUrl?: (id: string) => string | undefined }
  ).resolveTTSBaseUrl?.(providerId);
  return {
    providerId,
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    managed: true,
    userEndpoint: false,
    origin: 'configuration' as const,
  };
}

/** In-memory DocumentStore stub: just the methods the roster tools use. */
function makeStore(initial: CourseDocument | null = null): CourseStore {
  let doc = initial;
  const store = {
    async loadDocument() {
      return doc;
    },
    async saveDocument(next: CourseDocument) {
      doc = next;
    },
  };
  return store as unknown as CourseStore;
}

function makeDoc(opts: { roster?: GeneratedAgentConfig[] } = {}): CourseDocument {
  const roster = opts.roster;
  return {
    stage: {
      id: 'stage-test',
      name: 'Test Course',
      ...(roster ? { generatedAgentConfigs: roster, agentIds: roster.map((a) => a.id) } : {}),
    } as CourseDocument['stage'],
    scenes: [],
    outline: { outlines: [], generationComplete: true },
  };
}

interface ToolResultShape {
  isError?: boolean;
  content: { type: string; text: string }[];
  details?: Record<string, unknown>;
}

function buildTools(deps: Record<string, unknown> = {}): AgentTool<never, never>[] {
  return buildRosterTools({
    ttsConnection: ttsFromMocks(),
    store: makeStore(makeDoc()),
    onCheckpoint: () => {},
    ...deps,
  });
}

async function runTool(
  store: CourseStore,
  name: 'set_roster' | 'list_voices',
  params: Record<string, unknown> = {},
  deps: Record<string, unknown> = {},
): Promise<ToolResultShape> {
  const tools = buildRosterTools({
    ttsConnection: ttsFromMocks(),
    store,
    onCheckpoint: () => {},
    ...deps,
  });
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`${name} not registered`);
  return (await tool.execute('call-1', params as never)) as ToolResultShape;
}

function llmAgent(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'Prof. Lin',
    role: 'teacher',
    persona: 'A patient mentor who builds from what students know.',
    avatar: '/avatars/teacher.png',
    color: '#111111',
    priority: 10,
    ...extra,
  };
}

describe('set_roster', () => {
  beforeEach(() => {
    // set_roster validates a `voice` binding against the served providers, so
    // the provider map has to be a real (possibly empty) object per test.
    mocks.enabledServerTTSProviderIds.mockReset();
    mocks.enabledServerTTSProviderIds.mockReturnValue([]);
    mocks.resolveTTSApiKey.mockReset();
    mocks.resolveTTSApiKey.mockReturnValue('sk-test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists the explicit roster, minting gen- ids when omitted', async () => {
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          id: 'named-teacher',
          name: 'Prof. Lin',
          role: 'teacher',
          persona: 'A patient mentor.',
          voiceDesign: {
            identity: 'middle-aged male teacher',
            texture: 'warm low',
            delivery: 'calm',
          },
        },
        { name: 'Sam', role: 'student', persona: 'Curious.' },
        { name: 'Ada', role: 'student', persona: 'Diligent.' },
      ],
    });

    expect(result.isError).toBeUndefined();
    const doc = await store.loadDocument('stage-test');
    const roster = doc?.stage?.generatedAgentConfigs;
    expect(roster).toHaveLength(3);
    expect(roster?.[0]).toMatchObject({ id: 'named-teacher', name: 'Prof. Lin', role: 'teacher' });
    expect(roster?.[1]?.id).toMatch(/^gen-[A-Za-z0-9_-]{8}$/);
    expect(roster?.[0]?.voiceDesign).toEqual({
      identity: 'middle-aged male teacher',
      texture: 'warm low',
      delivery: 'calm',
    });
    expect(doc?.stage?.agentIds).toEqual(roster?.map((agent) => agent.id));
  });

  // Codex P2 on PR #1908: set_roster must advertise and persist language-independent
  // voiceDesign.gender. A Chinese identity like 「年轻女性学生」 has no English
  // male/female fallback, so dropping gender on rewrite sends fallbacks back to
  // the index pick and can mismatch catalogue gender again.
  it('persists language-independent voiceDesign.gender for non-English identities', async () => {
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          name: '林老师',
          role: 'teacher',
          persona: '耐心引导，从已知出发。',
          voiceDesign: {
            identity: '中年男教师',
            gender: 'male',
            texture: '沉稳低沉',
            delivery: '从容鼓励',
          },
        },
        {
          name: '小雨',
          role: 'student',
          persona: '好奇爱问。',
          voiceDesign: {
            identity: '年轻女性学生',
            gender: 'female',
            texture: '清亮轻快',
            delivery: '活泼认真',
          },
        },
        { name: '阿杰', role: 'student', persona: '认真听讲。' },
      ],
    });

    expect(result.isError).toBeUndefined();
    const roster = (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs ?? [];
    expect(roster[0]?.voiceDesign).toEqual({
      identity: '中年男教师',
      gender: 'male',
      texture: '沉稳低沉',
      delivery: '从容鼓励',
    });
    expect(roster[1]?.voiceDesign).toEqual({
      identity: '年轻女性学生',
      gender: 'female',
      texture: '清亮轻快',
      delivery: '活泼认真',
    });
    // Schema and runner guidance must advertise gender so a schema-following
    // rewrite cannot omit it for course-language identities.
    const tools = buildTools({ store });
    const setRoster = tools.find((tool) => tool.name === 'set_roster');
    expect(JSON.stringify(setRoster?.parameters)).toContain('"gender"');
    expect(ROSTER_TOOLS_PROMPT).toMatch(/voiceDesign\.gender|gender to "male"/);
  });

  it('requires gender whenever set_roster voiceDesign is present', () => {
    const setRoster = buildTools().find((tool) => tool.name === 'set_roster');
    expect(setRoster).toBeDefined();
    const teacher = { name: '林老师', role: 'teacher', persona: '耐心引导，从已知出发。' };
    const student = { name: '小雨', role: 'student', persona: '好奇爱问。' };
    const voiceDesign = {
      identity: '年轻女性学生',
      texture: '清亮轻快',
      delivery: '活泼认真',
    };
    expect(
      Value.Check(setRoster!.parameters, {
        stageId: 'stage-test',
        agents: [teacher, { ...student, voiceDesign: { ...voiceDesign, gender: 'female' } }],
      }),
    ).toBe(true);
    expect(
      Value.Check(setRoster!.parameters, {
        stageId: 'stage-test',
        agents: [teacher, { ...student, voiceDesign: { ...voiceDesign, gender: 'male' } }],
      }),
    ).toBe(true);
    // voiceDesign stays optional; a design without gender is not schema-valid.
    expect(
      Value.Check(setRoster!.parameters, {
        stageId: 'stage-test',
        agents: [teacher, student],
      }),
    ).toBe(true);
    expect(
      Value.Check(setRoster!.parameters, {
        stageId: 'stage-test',
        agents: [teacher, { ...student, voiceDesign }],
      }),
    ).toBe(false);
    expect(
      Value.Check(setRoster!.parameters, {
        stageId: 'stage-test',
        agents: [teacher, { ...student, voiceDesign: { ...voiceDesign, gender: '女性' } }],
      }),
    ).toBe(false);
  });

  it('rejects fewer than 2 agents', async () => {
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [{ name: 'Only', role: 'teacher', persona: 'solo' }],
    });
    expect(result.isError).toBe(true);
    expect(result.details?.error).toBe('at-least-2-agents');
  });

  it('rejects rosters without exactly one teacher', async () => {
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        { name: 'A', role: 'student', persona: 'a' },
        { name: 'B', role: 'student', persona: 'b' },
        { name: 'C', role: 'student', persona: 'c' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.details?.error).toBe('teacher-count');
  });

  it('refuses when no stage document exists', async () => {
    const store = makeStore(null);
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-missing',
      agents: [
        { name: 'T', role: 'teacher', persona: 't' },
        { name: 'S', role: 'student', persona: 's' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.details?.blocked).toBe('no-document');
  });

  it('rejects a voice that is not in the deployment voice catalog', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          name: 'Andrew Ng',
          role: 'teacher',
          persona: 'Explains supervised learning from first principles.',
          voice: 'qwen-tts::enda',
        },
        { name: 'Leo', role: 'student', persona: 'Asks basic questions.' },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.details?.error).toBe('voice-not-in-catalog');
    // Nothing may be persisted: a half-applied roster is worse than none.
    expect((await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs).toBeUndefined();
  });

  it('binds a voice from the deployment catalog and reports it in the summary', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['doubao-tts']);
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          name: 'Andrew Ng',
          role: 'teacher',
          persona: 'Explains supervised learning from first principles.',
          voice: 'doubao-tts::zh_female_vv_uranus_bigtts',
        },
        { name: 'Leo', role: 'student', persona: 'Asks basic questions.' },
      ],
    });

    expect(result.isError).toBeUndefined();
    const roster = (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs ?? [];
    expect(roster[0]?.voiceConfig).toEqual({
      providerId: 'doubao-tts',
      voiceId: 'zh_female_vv_uranus_bigtts',
    });
    expect(roster[1]?.voiceConfig).toBeUndefined();
    expect(result.content[0].text).toContain(
      'Andrew Ng [teacher] (doubao-tts::zh_female_vv_uranus_bigtts)',
    );
  });

  // A cloned voice registered THIS session (register_voice → shared registry)
  // is part of the list_voices catalog, so set_roster accepts the binding —
  // the acceptance path the loop demands: agent runs list_voices → set_roster
  // and the roster really carries the providerId::voiceId binding.
  it('binds a voice registered this session by register_voice', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    const registeredVoices = [
      { providerId: 'qwen-tts', voiceId: 'enda', name: 'Enda', kind: 'clone' },
    ];
    const store = makeStore(makeDoc());
    const result = await runTool(
      store,
      'set_roster',
      {
        stageId: 'stage-test',
        agents: [
          {
            name: 'Andrew Ng',
            role: 'teacher',
            persona: 'Explains supervised learning from first principles.',
            voice: 'qwen-tts::enda',
          },
          { name: 'Leo', role: 'student', persona: 'Asks basic questions.' },
        ],
      },
      { registeredVoices },
    );

    expect(result.isError).toBeUndefined();
    const roster = (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs ?? [];
    expect(roster[0]?.voiceConfig).toEqual({ providerId: 'qwen-tts', voiceId: 'enda' });
    expect(result.content[0].text).toContain('Andrew Ng [teacher] (qwen-tts::enda)');
  });

  it('leaves voiceConfig unbound, and the summary bare, when no voice is passed', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        { name: 'Prof. Lin', role: 'teacher', persona: 'Mentor.' },
        { name: 'Sam', role: 'student', persona: 'Curious.' },
      ],
    });

    expect(result.isError).toBeUndefined();
    const roster = (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs ?? [];
    expect(roster.every((agent) => agent.voiceConfig === undefined)).toBe(true);
    expect(result.content[0].text).not.toContain('::');
  });

  it('rejects a voice bound to a provider this deployment does not serve', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          name: 'Teacher',
          role: 'teacher',
          persona: 'p',
          voice: 'some-other-provider::enda',
        },
        { name: 'Student', role: 'student', persona: 'p' },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.details?.error).toBe('voice-not-in-catalog');
    expect((await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs).toBeUndefined();
  });

  // A served-but-keyless provider is the subtler half: synthesis drops the
  // binding and falls back to the default voice with only a log line, so its
  // voices are excluded from the catalog and the binding is refused —
  // persisting it would store a roster that says one voice while every
  // synthesis produces another.
  it('rejects a voice whose provider is served but has no API key', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    mocks.resolveTTSApiKey.mockReturnValue('');
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          name: 'Teacher',
          role: 'teacher',
          persona: 'p',
          voice: 'qwen-tts::enda',
        },
        { name: 'Student', role: 'student', persona: 'p' },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.details?.error).toBe('voice-not-in-catalog');
    expect((await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs).toBeUndefined();
  });

  it('accepts a catalogue voice whose gender matches voiceDesign.gender', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['openai-tts']);
    const store = makeStore(makeDoc());
    const result = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        { name: '林老师', role: 'teacher', persona: '耐心引导。' },
        {
          name: '小雨',
          role: 'student',
          persona: '好奇爱问。',
          voice: 'openai-tts::nova',
          voiceDesign: {
            identity: '年轻女性学生',
            gender: 'female',
            texture: '清亮',
            delivery: '轻快',
          },
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    const roster = (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs ?? [];
    expect(roster[1]?.voiceConfig).toEqual({ providerId: 'openai-tts', voiceId: 'nova' });
    expect(roster[1]?.voiceDesign?.gender).toBe('female');
  });

  it('accepts a neutral or unknown voice gender and a binding with no voiceDesign.gender', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['openai-tts']);
    const store = makeStore(makeDoc());
    const femaleDesign = {
      identity: '年轻女性学生',
      gender: 'female' as const,
      texture: '清亮',
      delivery: '轻快',
    };
    const neutral = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        { name: '林老师', role: 'teacher', persona: '耐心引导。' },
        {
          name: '小雨',
          role: 'student',
          persona: '好奇爱问。',
          voice: 'openai-tts::alloy',
          voiceDesign: femaleDesign,
        },
      ],
    });
    expect(neutral.isError).toBeUndefined();
    expect(
      (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs?.[1]?.voiceConfig,
    ).toEqual({ providerId: 'openai-tts', voiceId: 'alloy' });

    const unknown = await runTool(
      store,
      'set_roster',
      {
        stageId: 'stage-test',
        agents: [
          { name: '林老师', role: 'teacher', persona: '耐心引导。' },
          {
            name: '小雨',
            role: 'student',
            persona: '好奇爱问。',
            voice: 'openai-tts::session-voice',
            voiceDesign: femaleDesign,
          },
        ],
      },
      {
        registeredVoices: [{ providerId: 'openai-tts', voiceId: 'session-voice', name: 'Session' }],
      },
    );
    expect(unknown.isError).toBeUndefined();
    expect(
      (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs?.[1]?.voiceConfig,
    ).toEqual({ providerId: 'openai-tts', voiceId: 'session-voice' });

    const noDesignGender = await runTool(store, 'set_roster', {
      stageId: 'stage-test',
      agents: [
        {
          name: '林老师',
          role: 'teacher',
          persona: '耐心引导。',
          voice: 'openai-tts::echo',
        },
        { name: '小雨', role: 'student', persona: '好奇爱问。' },
      ],
    });
    expect(noDesignGender.isError).toBeUndefined();
    expect(
      (await store.loadDocument('stage-test'))?.stage?.generatedAgentConfigs?.[0]?.voiceConfig,
    ).toEqual({ providerId: 'openai-tts', voiceId: 'echo' });
  });
});

describe('list_voices', () => {
  beforeEach(() => {
    mocks.enabledServerTTSProviderIds.mockReset();
    mocks.enabledServerTTSProviderIds.mockReturnValue([]);
    mocks.resolveTTSApiKey.mockReset();
    mocks.resolveTTSApiKey.mockReturnValue('sk-test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports every served provider preset as a flat providerId::voiceId pair', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['doubao-tts']);
    const result = await runTool(makeStore(makeDoc()), 'list_voices', {});
    const voices = (result.details?.voices ?? []) as Array<Record<string, unknown>>;
    expect(result.isError).toBeUndefined();
    expect(voices).toContainEqual({
      binding: 'doubao-tts::zh_female_vv_uranus_bigtts',
      providerId: 'doubao-tts',
      voiceId: 'zh_female_vv_uranus_bigtts',
      name: 'Vivi 2.0',
      language: 'zh-CN',
      gender: 'female',
    });
    expect(voices).toContainEqual(
      expect.objectContaining({ binding: 'doubao-tts::zh_male_m191_uranus_bigtts' }),
    );
  });

  it('includes a voice registered this session by register_voice', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    const registeredVoices = [
      { providerId: 'qwen-tts', voiceId: 'enda', name: 'Enda', kind: 'clone' },
    ];
    const result = await runTool(makeStore(makeDoc()), 'list_voices', {}, { registeredVoices });
    const voices = (result.details?.voices ?? []) as Array<Record<string, unknown>>;
    expect(voices).toContainEqual({
      binding: 'qwen-tts::enda',
      providerId: 'qwen-tts',
      voiceId: 'enda',
      name: 'Enda',
      language: 'auto',
    });
  });

  // Paid vendor showcase presets must never reach the agent even when the
  // provider is served AND keyed — explicit provider flag, not "no env so
  // absent" (declared exclusion mechanism).
  it('lists the voices of the tts slot provider only', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['doubao-tts']);
    const result = await runTool(makeStore(makeDoc()), 'list_voices', {});
    const voices = (result.details?.voices ?? []) as Array<Record<string, unknown>>;
    const bindings = voices.map((voice) => voice.binding);
    expect(bindings).toContain('doubao-tts::zh_female_vv_uranus_bigtts');
    expect(bindings.every((binding) => String(binding).startsWith('doubao-tts::'))).toBe(true);
  });

  it('never exposes paid qwen-tts presets even when it is the keyed tts provider', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['qwen-tts']);
    const result = await runTool(makeStore(makeDoc()), 'list_voices', {});
    const voices = (result.details?.voices ?? []) as Array<Record<string, unknown>>;
    const bindings = voices.map((voice) => voice.binding);
    expect(bindings).not.toContain('qwen-tts::Cherry');
    expect(bindings.some((binding) => String(binding).startsWith('qwen-tts::'))).toBe(false);
  });

  it('excludes providers whose synthesis would be silently skipped (keyless)', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue(['doubao-tts']);
    mocks.resolveTTSApiKey.mockReturnValue('');
    const result = await runTool(makeStore(makeDoc()), 'list_voices', {});
    const voices = (result.details?.voices ?? []) as Array<Record<string, unknown>>;
    expect(voices).toHaveLength(0);
  });

  it('reports an empty catalog message when nothing is served', async () => {
    const result = await runTool(makeStore(makeDoc()), 'list_voices', {});
    expect(result.details?.voices).toEqual([]);
    expect(result.content[0].text).toContain('no bindable TTS voices');
  });
});

describe('roster abort handling', () => {
  it('set_roster throws aborted without persisting when the run signal is already aborted', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue([]);
    mocks.resolveTTSApiKey.mockReturnValue('sk-test');
    const store = makeStore(makeDoc());
    const controller = new AbortController();
    controller.abort();
    const tools = buildRosterTools({
      ttsConnection: ttsFromMocks(),
      store,
      onCheckpoint: () => {},
    });
    const set = tools.find((candidate) => candidate.name === 'set_roster');
    if (!set) throw new Error('set_roster not registered');

    await expect(
      set.execute(
        'call-1',
        { stageId: 'stage-test', agents: [llmAgent({}), llmAgent({ role: 'student' })] } as never,
        controller.signal,
      ),
    ).rejects.toThrow('aborted');
    const doc = await store.loadDocument('stage-test');
    expect(doc?.stage?.generatedAgentConfigs).toBeUndefined();
  });
});

describe('roster owner gate (reference semantics)', () => {
  it('refuses a foreign stage on set_roster before any store IO', async () => {
    mocks.enabledServerTTSProviderIds.mockReturnValue([]);
    mocks.resolveTTSApiKey.mockReturnValue('sk-test');
    const store = makeStore(makeDoc());
    const save = vi.spyOn(store as unknown as { saveDocument(): Promise<void> }, 'saveDocument');
    const tools = withOwnerStageAuthorization(
      buildRosterTools({ ttsConnection: ttsFromMocks(), store, onCheckpoint: () => {} }),
      {
        stageAccess: async () => ({ kind: 'foreign' as const }),
      },
    );
    const set = tools.find((candidate) => candidate.name === 'set_roster');
    if (!set) throw new Error('set_roster not registered');

    const result = (await set.execute('call-1', {
      stageId: 'stage-foreign',
      agents: [llmAgent({}), llmAgent({ role: 'student' })],
    } as never)) as ToolResultShape;
    expect(result).toMatchObject({
      isError: true,
      details: { refused: true, stageId: 'stage-foreign' },
    });
    expect(result.content[0].text).toContain('does not belong to this session user');
    expect(save).not.toHaveBeenCalled();
  });

  it('list_voices (no stage target) passes through the owner gate untouched', async () => {
    const tools = withOwnerStageAuthorization(
      buildRosterTools({
        ttsConnection: ttsFromMocks(),
        store: makeStore(makeDoc()),
        onCheckpoint: () => {},
      }),
      {
        stageAccess: async () => ({ kind: 'foreign' as const }),
      },
    );
    const list = tools.find((candidate) => candidate.name === 'list_voices');
    if (!list) throw new Error('list_voices not registered');
    const result = (await list.execute('call-1', {} as never)) as ToolResultShape;
    expect(result.isError).toBeUndefined();
  });
});

describe('roster tool registry', () => {
  it('registers set_roster and list_voices, and not the retired generate_roster, in ROSTER_TOOL_NAMES', () => {
    expect(ROSTER_TOOL_NAMES).toEqual(['list_voices', 'set_roster']);
    expect(ROSTER_TOOL_NAMES).not.toContain('generate_roster');
  });

  it('exposes set_roster and list_voices from the toolset', () => {
    const names = buildTools().map((candidate) => candidate.name);
    expect(names).toContain('set_roster');
    expect(names).toContain('list_voices');
    expect(names).not.toContain('generate_roster');
  });
});

it('shares a successful account lookup only within its runner and binds newly registered voices', async () => {
  const connection = {
    providerId: 'minimax-tts',
    managed: false,
    apiKey: 'test-workspace-key',
    userEndpoint: false,
    origin: 'configuration',
  };
  const store = makeStore(makeDoc());
  const registeredVoices: Array<{
    providerId: string;
    voiceId: string;
    name: string;
    kind: 'clone';
  }> = [];
  const tools = buildTools({ store, ttsConnection: connection, registeredVoices });
  const list = tools.find((tool) => tool.name === 'list_voices')!;
  const set = tools.find((tool) => tool.name === 'set_roster')!;
  const listBindings = async () => {
    const { details } = (await list.execute('list', {} as never)) as ToolResultShape;
    return (details?.voices as Array<{ binding: string }>).map((v) => v.binding);
  };
  mocks.listAccountVoices
    .mockRejectedValueOnce(new Error('Account listing unavailable'))
    .mockResolvedValueOnce([
      { id: 'female-yujie', name: 'Duplicate', kind: 'system' },
      { id: 'remote-voice', name: 'Studio', kind: 'designed' },
    ])
    .mockResolvedValueOnce([{ id: 'second-account', name: 'Second', kind: 'clone' }]);
  expect(await listBindings()).toContain('minimax-tts::female-yujie');
  const second = await listBindings();
  expect(second).toContain('minimax-tts::remote-voice');
  expect(second.filter((id) => id === 'minimax-tts::female-yujie')).toHaveLength(1);
  registeredVoices.push({
    providerId: 'minimax-tts',
    voiceId: 'session-voice',
    name: 'Fresh',
    kind: 'clone',
  });
  await set.execute('bind', {
    stageId: 'stage-test',
    agents: [
      llmAgent({ voice: 'minimax-tts::remote-voice' }),
      llmAgent({ name: 'Student', role: 'student', voice: 'minimax-tts::session-voice' }),
    ],
  } as never);
  const agents = (await store.loadDocument('stage-test'))?.stage.generatedAgentConfigs;
  expect(agents?.map((agent) => agent.voiceConfig?.voiceId)).toEqual([
    'remote-voice',
    'session-voice',
  ]);

  const other = await runTool(
    makeStore(makeDoc()),
    'list_voices',
    {},
    {
      ttsConnection: { ...connection, apiKey: 'other-workspace-key' },
    },
  );
  const otherIds = (other.details?.voices as Array<{ voiceId: string }>).map((v) => v.voiceId);
  expect(otherIds).toContain('second-account');
  expect(otherIds).not.toContain('remote-voice');
});

it.each(['openai-tts'])(
  'uses a replacement catalogue in list_voices and set_roster for %s',
  async (providerId) => {
    const ttsConnection = {
      providerId,
      apiKey: 'test-key',
      managed: true,
      userEndpoint: false,
      origin: 'configuration',
      voices: [{ id: 'vivian', name: 'Vivian' }],
    };
    const store = makeStore(makeDoc());
    const listed = await runTool(store, 'list_voices', {}, { ttsConnection });
    expect(
      (listed.details?.voices as Array<{ binding: string }>).map((voice) => voice.binding),
    ).toEqual([`${providerId}::vivian`]);
    const result = await runTool(
      store,
      'set_roster',
      {
        stageId: 'stage-test',
        agents: [
          {
            name: 'Teacher',
            role: 'teacher',
            persona: 'Patient teacher.',
            voice: `${providerId}::vivian`,
          },
          { name: 'Student', role: 'student', persona: 'Curious learner.' },
        ],
      },
      { ttsConnection },
    );
    expect(result.isError).toBeUndefined();
  },
);

it.each([false, true])(
  'honors the explicit ElevenLabs catalogue when a session clone is listed: %s',
  async (listedClone) => {
    const providerId = 'elevenlabs-tts';
    const clone = { providerId, voiceId: 'session-clone', name: 'Session clone', kind: 'clone' };
    const voices = [{ id: 'configured', name: 'Configured' }];
    if (listedClone) voices.push({ id: clone.voiceId, name: clone.name });
    const deps = {
      ttsConnection: {
        providerId,
        voices,
        apiKey: 'test-key',
        managed: true,
        userEndpoint: false,
        origin: 'configuration',
      },
      registeredVoices: [clone],
    };
    const store = makeStore(makeDoc());
    const list = await runTool(store, 'list_voices', {}, deps);
    expect
      .soft((list.details?.voices as Array<{ voiceId: string }>).map((v) => v.voiceId))
      .toEqual(voices.map((v) => v.id));
    const result = await runTool(
      store,
      'set_roster',
      {
        stageId: 'stage-test',
        agents: [
          llmAgent({ voice: providerId + '::' + clone.voiceId }),
          llmAgent({ name: 'Student', role: 'student' }),
        ],
      },
      deps,
    );
    expect(result.isError).toBe(listedClone ? undefined : true);
    const doc = await store.loadDocument('stage-test');
    expect(doc?.stage.generatedAgentConfigs?.[0]?.voiceConfig?.voiceId).toBe(
      listedClone ? clone.voiceId : undefined,
    );
  },
);

it('keeps excluded configured Qwen voices out of roster tools while allowing registered clones', async () => {
  const ttsConnection = {
    providerId: 'qwen-tts',
    apiKey: 'test-key',
    managed: true,
    userEndpoint: false,
    origin: 'configuration',
    voices: [{ id: 'vivian', name: 'Vivian' }],
  };
  const registeredVoices = [
    { providerId: 'qwen-tts', voiceId: 'my-clone', name: 'My clone', kind: 'clone' },
  ];
  const store = makeStore(makeDoc());
  const listed = await runTool(store, 'list_voices', {}, { ttsConnection, registeredVoices });
  expect(
    (listed.details?.voices as Array<{ binding: string }>).map((voice) => voice.binding),
  ).toEqual(['qwen-tts::my-clone']);
  const roster = (voice: string) => ({
    stageId: 'stage-test',
    agents: [
      { name: 'Teacher', role: 'teacher', persona: 'Patient teacher.', voice },
      { name: 'Student', role: 'student', persona: 'Curious learner.' },
    ],
  });
  const rejected = await runTool(store, 'set_roster', roster('qwen-tts::vivian'), {
    ttsConnection,
    registeredVoices,
  });
  expect(rejected.isError).toBe(true);
  const accepted = await runTool(store, 'set_roster', roster('qwen-tts::my-clone'), {
    ttsConnection,
    registeredVoices,
  });
  expect(accepted.isError).toBeUndefined();
});

describe('voice registration instructions and capability awareness', () => {
  it('ROSTER_TOOLS_PROMPT does not unconditionally instruct register_voice and forbids it without a configured backend', () => {
    expect(ROSTER_TOOLS_PROMPT).toContain(
      'register_voice must not be attempted without a configured backend.',
    );
    expect(ROSTER_TOOLS_PROMPT).toContain('re-register it if voice registration is available');
    expect(ROSTER_TOOLS_PROMPT).not.toMatch(/re-register it, bind a catalog voice/);
  });

  it('list_voices description omits voice registration when backend is unavailable and warns against attempting it', () => {
    const tools = buildRosterTools({
      store: makeStore(makeDoc()),
      onCheckpoint: () => {},
      ttsConnection: null,
    });
    const listVoices = tools.find((t) => t.name === 'list_voices');
    expect(listVoices).toBeDefined();
    expect(listVoices?.description).toContain(
      'register_voice must not be attempted without a configured backend.',
    );
    expect(listVoices?.description).not.toContain(
      'After register_voice, check this list for the clone before binding it.',
    );
  });

  it('list_voices description preserves existing instructions when voice registration backend is available', () => {
    const tools = buildRosterTools({
      store: makeStore(makeDoc()),
      onCheckpoint: () => {},
      ttsConnection: {
        providerId: 'qwen-tts',
        apiKey: 'test-key',
        managed: true,
        userEndpoint: false,
        origin: 'configuration',
      },
    });
    const listVoices = tools.find((t) => t.name === 'list_voices');
    expect(listVoices).toBeDefined();
    expect(listVoices?.description).toContain(
      'After register_voice, check this list for the clone before binding it.',
    );
    expect(listVoices?.description).not.toContain(
      'register_voice must not be attempted without a configured backend.',
    );
  });
});
