import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ConfigEnv,
  ModelConfigError,
  loadModelConfigFile,
  parseModelConfig,
} from '@/lib/server/model-config/openmaic-yml';

const env = { MINIMAX_API_KEY: 'sk-test' };

function issuesOf(text: string, overrides: ConfigEnv = env): readonly string[] {
  try {
    parseModelConfig(text, { env: overrides });
  } catch (error) {
    expect(error).toBeInstanceOf(ModelConfigError);
    return (error as ModelConfigError).issues;
  }
  throw new Error('expected the configuration to be refused');
}

const EXAMPLE = `
providers:
  minimax:
    preset: minimax
    apiKey: \${MINIMAX_API_KEY}
  local:
    preset: openai-compatible
    baseUrl: http://ollama:11434/v1

slots:
  llm: minimax:MiniMax-M3
  course.content.slide:
    model: minimax:MiniMax-M3
    thinking: { enabled: false }
    fallback: minimax:MiniMax-M2.7
  classroom: local:qwen3:8b
  tts: minimax:speech-2.8-turbo
  video: null

lock: [tts, video]
allowUserKeys: false
`;

describe('parseModelConfig', () => {
  it('accepts chapter slot assignment, disablement and a deployment lock', () => {
    for (const value of ['null', 'local:chapter-model']) {
      const config = parseModelConfig(
        `providers:\n  local:\n    preset: openai-compatible\n    baseUrl: https://example.test/v1\nslots:\n  material.chapters: ${value}\nlock: [material.chapters]\n`,
      );
      expect(config.slots?.['material.chapters']).toBe(value === 'null' ? null : value);
      expect(config.lock).toEqual(['material.chapters']);
    }
  });
  it('accepts the RFC example and interpolates secrets', () => {
    const config = parseModelConfig(EXAMPLE, { env });
    expect(config.providers?.minimax.apiKey).toBe('sk-test');
    expect(config.slots?.video).toBeNull();
    expect(config.slots?.classroom).toBe('local:qwen3:8b');
    expect(config.lock).toEqual(['tts', 'video']);
    expect(config.allowUserKeys).toBe(false);
  });

  it('leaves lock, allowUserKeys and allowAccountPlans out when the file does not set them', () => {
    const config = parseModelConfig('slots:\n  video: null\n', { env });
    expect(config).toEqual({ slots: { video: null } });
  });

  it('accepts allowAccountPlans: false while keeping allowUserKeys enabled', () => {
    const config = parseModelConfig('allowUserKeys: true\nallowAccountPlans: false\n', { env });
    expect(config).toEqual({ allowUserKeys: true, allowAccountPlans: false });
  });

  it('accepts lock: all, and a locked slot written as null', () => {
    expect(parseModelConfig('lock: all\n', { env })).toEqual({ lock: 'all' });
    expect(parseModelConfig('slots:\n  video: null\nlock: [video]\n', { env }).lock).toEqual([
      'video',
    ]);
  });

  it('refuses locking an unknown slot or one not written under slots, by position', () => {
    expect(issuesOf('slots:\n  video: null\nlock: [video, course.summary, image]\n')).toEqual([
      'lock.1: unknown slot "course.summary"',
      'lock.2: image is locked but not written under slots; give it its value there (null keeps it off)',
    ]);
    expect(issuesOf('lock: everything\n')).toEqual(['lock: expected "all" or a list of slots']);
  });

  it('refuses the policy key, naming allowUserKeys', () => {
    const issues = issuesOf('policy:\n  allowWorkspaceProviders: false\n');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^policy: .*allowUserKeys/);
  });

  it('treats an empty file as no configuration', () => {
    expect(parseModelConfig('', { env })).toEqual({});
    expect(parseModelConfig('# nothing yet\n', { env })).toEqual({});
  });

  it('refuses an unset environment variable, naming the field and the variable', () => {
    const issues = issuesOf(EXAMPLE, {});
    expect(issues).toContainEqual(
      'providers.minimax.apiKey: environment variable MINIMAX_API_KEY is not set',
    );
  });

  it('refuses invalid YAML', () => {
    expect(issuesOf('providers: [unclosed')[0]).toMatch(/^not valid YAML/);
  });

  it('refuses unknown keys, slots and presets', () => {
    expect(issuesOf('models: {}\n')).toHaveLength(1);
    expect(issuesOf('slots:\n  course.summary: null\n')).toEqual([
      'slots.course.summary: unknown slot',
    ]);
    expect(issuesOf('providers:\n  x:\n    preset: nope\n')).toEqual([
      'providers.x.preset: unknown preset "nope"',
    ]);
  });

  it('keeps loading a provider whose preset was retired (veo) and the slots naming it', () => {
    // Google shut down the Veo provider's last models (#1940). A file written
    // for an earlier version must not stop the server; the deployment layer
    // leaves the provider unused and says so.
    expect(
      parseModelConfig(
        'providers:\n  veo:\n    preset: veo\n    apiKey: k\nslots:\n  video: veo:veo-3.1-generate-preview\n',
        { env },
      ),
    ).toEqual({
      providers: { veo: { preset: 'veo', apiKey: 'k' } },
      slots: { video: 'veo:veo-3.1-generate-preview' },
    });
  });

  it('refuses an OpenAI-compatible provider without a base URL', () => {
    expect(issuesOf('providers:\n  local:\n    preset: openai-compatible\n')).toEqual([
      'providers.local.baseUrl: preset "openai-compatible" needs a baseUrl',
    ]);
  });

  it('refuses assignments to undeclared providers or capabilities the preset lacks', () => {
    expect(issuesOf('slots:\n  llm: ghost:model\n')).toEqual([
      'slots.llm: provider "ghost" is not declared under providers',
    ]);
    const kimi =
      'providers:\n  kimi:\n    preset: kimi-coding-plan\n    apiKey: k\nslots:\n  tts: kimi:voice\n';
    expect(issuesOf(kimi)).toEqual([
      'slots.tts: provider "kimi" (preset "kimi-coding-plan") does not offer tts',
    ]);
  });

  it('checks the fallback model like the primary one', () => {
    const text = `${EXAMPLE}\n`.replace('fallback: minimax:MiniMax-M2.7', 'fallback: ghost:model');
    expect(issuesOf(text)).toEqual([
      'slots.course.content.slide.fallback: provider "ghost" is not declared under providers',
    ]);
  });

  it('refuses a fallback on every slot whose calls never use one', () => {
    const base = 'providers:\n  m:\n    preset: minimax\n    apiKey: k\nslots:\n';
    for (const slot of ['tts', 'asr', 'image', 'video', 'webSearch', 'webFetch', 'document']) {
      expect(issuesOf(`${base}  ${slot}:\n    model: m\n    fallback: m\n`)).toContain(
        `slots.${slot}.fallback: only language model slots use a fallback`,
      );
    }
  });

  it('keeps agent driver parameters on the agent slot', () => {
    const base = 'providers:\n  m:\n    preset: minimax\n    apiKey: k\nslots:\n';
    expect(() =>
      parseModelConfig(
        `${base}  agent:\n    model: m:MiniMax-M3\n    api: openai-completions\n    contextWindow: 128000\n`,
        {
          env,
        },
      ),
    ).not.toThrow();
    expect(issuesOf(`${base}  llm:\n    model: m:MiniMax-M3\n    contextWindow: 128000\n`)).toEqual(
      ['slots.llm: api and contextWindow only apply to the agent slot'],
    );
  });

  it('refuses a thinking effort on the agent slot but not its other thinking settings', () => {
    const base = 'providers:\n  m:\n    preset: minimax\n    apiKey: k\nslots:\n';
    expect(
      issuesOf(`${base}  agent:\n    model: m:MiniMax-M3\n    thinking: { effort: high }\n`),
    ).toEqual([
      'slots.agent.thinking.effort: the agent slot cannot set a thinking effort, because its ' +
        'tool calls cannot be combined with a reasoning effort; set thinking.mode instead',
    ]);
    expect(() =>
      parseModelConfig(
        `${base}  agent:\n    model: m:MiniMax-M3\n    thinking: { mode: enabled }\n`,
        {
          env,
        },
      ),
    ).not.toThrow();
    // An effort on llm stays valid: the agent drops it when it inherits.
    expect(() =>
      parseModelConfig(`${base}  llm:\n    model: m:MiniMax-M3\n    thinking: { effort: high }\n`, {
        env,
      }),
    ).not.toThrow();
  });

  it('validates thinking options strictly', () => {
    const text = EXAMPLE.replace('thinking: { enabled: false }', 'thinking: { mode: sometimes }');
    expect(issuesOf(text)).toHaveLength(1);
    expect(issuesOf(text)[0]).toMatch(/^slots\.course\.content\.slide\.thinking\.mode:/);
  });

  it('does not take inherited object keys for declared providers', () => {
    expect(issuesOf('slots:\n  llm: constructor:m\n')).toEqual([
      'slots.llm: provider "constructor" is not declared under providers',
    ]);
    const fallback =
      'providers:\n  m:\n    preset: minimax\n    apiKey: k\nslots:\n  llm:\n    model: m:MiniMax-M3\n    fallback: constructor:x\n';
    expect(issuesOf(fallback)).toEqual([
      'slots.llm.fallback: provider "constructor" is not declared under providers',
    ]);
  });

  it('refuses YAML values that are not mappings where mappings are expected', () => {
    expect(issuesOf('slots: 2026-01-01\n')).toEqual([
      'slots: unsupported YAML value; quote it to use it as text',
    ]);
    expect(issuesOf('2026-01-01\n')).toEqual([
      '(root): unsupported YAML value; quote it to use it as text',
    ]);
  });

  it('refuses a YAML alias that refers back to itself', () => {
    const issues = issuesOf('providers: &p\n  loop: *p\n');
    expect(issues).toContainEqual('providers.loop: a YAML alias refers back to itself');
  });

  it('accepts lowercase variable names and keeps secrets that contain "${"', () => {
    const text = 'providers:\n  m:\n    preset: minimax\n    apiKey: ${lower_key}\n';
    const config = parseModelConfig(text, { env: { lower_key: 'a${b}c' } });
    expect(config.providers?.m.apiKey).toBe('a${b}c');
  });

  it('refuses a placeholder with no closing brace', () => {
    const text = 'providers:\n  m:\n    preset: minimax\n    apiKey: "${SECRET"\n';
    expect(issuesOf(text, { SECRET: 'x' })).toEqual([
      'providers.m.apiKey: "${" has no closing "}"',
    ]);
  });

  it('only reads variables the environment really has', () => {
    const text = 'providers:\n  m:\n    preset: minimax\n    apiKey: ${constructor}\n';
    expect(issuesOf(text, {})).toEqual([
      'providers.m.apiKey: environment variable constructor is not set',
    ]);
    expect(() => parseModelConfig(text)).toThrow(/environment variable constructor is not set/);
    // An inherited string value is not a variable of this environment either.
    const inherited = Object.create({ INHERITED: 'from-prototype' }) as Record<string, string>;
    expect(
      issuesOf('providers:\n  m:\n    preset: minimax\n    apiKey: ${INHERITED}\n', inherited),
    ).toEqual(['providers.m.apiKey: environment variable INHERITED is not set']);
  });

  it('reports every reference problem together once the document is valid', () => {
    const text = 'providers:\n  a:\n    preset: nope\nslots:\n  llm: ghost:m\n  tts: phantom:v\n';
    expect([...issuesOf(text)].sort()).toEqual(
      [
        'providers.a.preset: unknown preset "nope"',
        'slots.llm: provider "ghost" is not declared under providers',
        'slots.tts: provider "phantom" is not declared under providers',
      ].sort(),
    );
  });

  it('checks references only after the document itself is valid', () => {
    const text =
      'providers:\n  a:\n    preset: nope\n  b:\n    preset: minimax\n    extra: 1\nslots:\n  llm:\n    model: ghost:m\n    thinking: { mode: wrong }\n  course.summary: 123\n';
    const issues = issuesOf(text);
    expect(issues).toContainEqual('providers.b: Unrecognized key: "extra"');
    expect(issues).toContainEqual('slots.course.summary: unknown slot');
    expect(issues.some((issue) => issue.startsWith('slots.llm.thinking.mode:'))).toBe(true);
    expect(issues).toHaveLength(3); // one diagnostic per path
    expect(issues.join('\n')).not.toMatch(/unknown preset|not declared/);
  });

  it('does not check references built from a failed placeholder', () => {
    expect(issuesOf('slots:\n  llm: missing${M}:m\n', {})).toEqual([
      'slots.llm: environment variable M is not set',
    ]);
  });

  it('refuses __proto__ as a slot or provider id', () => {
    expect(issuesOf('slots:\n  __proto__: null\n')).toEqual(['slots.__proto__: unknown slot']);
    expect(issuesOf('providers:\n  __proto__:\n    preset: minimax\n')).toContainEqual(
      'providers.__proto__: invalid provider id',
    );
  });

  it('never prints a substituted secret or YAML source in diagnostics', () => {
    const secret = 'sk-do-not-print-7f3a';
    const preset = issuesOf('providers:\n  m:\n    preset: ${S}\n', { S: secret });
    expect(preset).toEqual([
      'providers.m.preset: unknown preset (value from an environment variable)',
    ]);
    const ref = issuesOf('slots:\n  llm: ${S}:model\n', { S: 'ghostprovider' });
    expect(ref.join('\n')).not.toContain('ghostprovider');
    const broken = issuesOf(`providers:\n  m:\n    apiKey: ${secret}\n    bad: [\n`);
    expect(broken).toHaveLength(1);
    expect(broken[0]).toMatch(/^not valid YAML at line \d+, column \d+$/);
    expect(broken[0]).not.toContain(secret);
    for (const text of [`apiKey: *${secret}\n`, `apiKey: !${secret} x\n`]) {
      const issues = issuesOf(text);
      expect(issues.join('\n')).not.toContain(secret);
    }
  });

  it.each([
    ['searxng', 'webSearch'],
    ['azure', 'chat'],
    ['mineru', 'document'],
  ])('requires a baseUrl for %s', (preset) => {
    expect(issuesOf(`providers:\n  p:\n    preset: ${preset}\n`)).toEqual([
      `providers.p.baseUrl: preset "${preset}" needs a baseUrl`,
    ]);
    expect(() =>
      parseModelConfig(`providers:\n  p:\n    preset: ${preset}\n    baseUrl: http://host:8080\n`, {
        env,
      }),
    ).not.toThrow();
  });
});

describe('provider-only references', () => {
  it('name the default model of a provider without models to pick', () => {
    const config = parseModelConfig(
      'providers:\n  tv:\n    preset: tavily\n    apiKey: k\nslots:\n  webSearch: tv\n',
      { env: {} },
    );
    expect(config.slots).toEqual({ webSearch: 'tv' });
  });

  it('are refused for a chat slot', () => {
    expect(() =>
      parseModelConfig(
        'providers:\n  mm:\n    preset: minimax\n    apiKey: k\nslots:\n  llm: mm\n',
        { env: {} },
      ),
    ).toThrow('slots.llm: a chat model needs "providerId:modelId"');
  });
});

describe('loadModelConfigFile', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-yml-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns null when there is no file', () => {
    expect(loadModelConfigFile({}, tempDir())).toBeNull();
  });

  it('reads openmaic.yml from the working directory', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'openmaic.yml'), EXAMPLE);
    expect(loadModelConfigFile(env, dir)?.slots?.llm).toBe('minimax:MiniMax-M3');
  });

  it('reads the file named by OPENMAIC_CONFIG, and refuses a missing one', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'models.yml'), 'slots:\n  video: null\n');
    expect(loadModelConfigFile({ OPENMAIC_CONFIG: 'models.yml' }, dir)?.slots?.video).toBeNull();
    expect(() => loadModelConfigFile({ OPENMAIC_CONFIG: 'missing.yml' }, dir)).toThrow(
      ModelConfigError,
    );
  });
});

describe('declared context windows', () => {
  const endpoint = 'preset: openai-compatible\n    baseUrl: http://host/v1\n';

  it('accepts a declared window per listed model', () => {
    const config = parseModelConfig(
      `providers:\n  local:\n    ${endpoint}    models: [m1, m2]\n    modelContextWindows:\n      m1: 1000000\n`,
      { env: {} },
    );
    expect(config.providers?.local.modelContextWindows).toEqual({ m1: 1000000 });
  });

  it('accepts a declared window for a model a slot references without a list', () => {
    const config = parseModelConfig(
      `providers:\n  local:\n    ${endpoint}    modelContextWindows:\n      m1: 1000000\nslots:\n  llm: local:m1\n`,
      { env: {} },
    );
    expect(config.providers?.local.modelContextWindows).toEqual({ m1: 1000000 });
  });

  it('refuses windows that are not positive integers', () => {
    for (const value of ['1.5', '0', '-1000']) {
      expect(
        issuesOf(
          `providers:\n  local:\n    ${endpoint}    models: [m1]\n    modelContextWindows:\n      m1: ${value}\n`,
        ),
      ).toContainEqual(expect.stringContaining('providers.local.modelContextWindows'));
    }
  });

  it('refuses a window for a model the provider does not serve', () => {
    expect(
      issuesOf(
        `providers:\n  local:\n    ${endpoint}    models: [m1]\n    modelContextWindows:\n      m2: 1000000\n`,
      ),
    ).toContainEqual(expect.stringContaining('is not a chat model this provider serves'));
  });

  it('refuses declared windows on a provider without chat', () => {
    expect(
      issuesOf(
        'providers:\n  fc:\n    preset: firecrawl\n    apiKey: k\n    modelContextWindows:\n      m1: 1000000\n',
      ),
    ).toContainEqual(
      'providers.fc.modelContextWindows: only chat providers support declared context windows',
    );
  });
});

describe('declared model vision', () => {
  const endpoint = 'preset: openai-compatible\n    baseUrl: http://host/v1\n';

  it('accepts vision: true on a model entry in openmaic.yml and normalizes models to ids', () => {
    const config = parseModelConfig(
      `providers:\n  local:\n    ${endpoint}    models:\n      - m1\n      - id: m2\n        vision: true\n`,
      { env: {} },
    );
    expect(config.providers?.local.models).toEqual(['m1', 'm2']);
    expect(config.providers?.local.modelVision).toEqual({ m2: true });
  });

  it('accepts modelVision for a model a slot references without a list', () => {
    const config = parseModelConfig(
      `providers:\n  local:\n    ${endpoint}    modelVision:\n      m1: true\nslots:\n  llm: local:m1\n`,
      { env: {} },
    );
    expect(config.providers?.local.modelVision).toEqual({ m1: true });
  });

  it('refuses conflicting vision declarations for the same model without leaking interpolated values', () => {
    const issues = issuesOf(
      `providers:\n  local:\n    ${endpoint}    models:\n      - id: \${MODEL_SECRET}\n        vision: true\n      - id: \${MODEL_SECRET}\n        vision: false\n`,
      { MODEL_SECRET: 'super-secret-value' },
    );
    expect(issues).toContainEqual(expect.stringContaining('conflicting vision declaration'));
    expect(issues.join('\n')).not.toContain('super-secret-value');
  });

  it('refuses modelVision for a model the provider does not serve', () => {
    expect(
      issuesOf(
        `providers:\n  local:\n    ${endpoint}    models: [m1]\n    modelVision:\n      m2: true\n`,
      ),
    ).toContainEqual(expect.stringContaining('is not a chat model this provider serves'));
  });

  it('refuses declared vision on a provider without chat', () => {
    expect(
      issuesOf(
        'providers:\n  fc:\n    preset: firecrawl\n    apiKey: k\n    models:\n      - id: m1\n        vision: true\n',
      ),
    ).toContainEqual(
      'providers.fc.modelVision: only chat providers support declared vision capabilities',
    );
  });
});
