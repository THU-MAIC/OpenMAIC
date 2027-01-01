import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_MIGRATION_NOTICE, PROVIDER_MIGRATION_URL } from '@/lib/config/provider-migration';
import { deprecatedProviderSettings } from '@/lib/server/provider-config';
import { loadDeploymentLayer } from '@/lib/server/model-config/deployment-layer';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-deployment-layer-'));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  for (const name of [
    'OPENMAIC_CONFIG',
    'ANTHROPIC_BASE_URL',
    'DEFAULT_MODEL',
    'MODEL_ROUTES',
    'MODEL_FALLBACK',
    'WEB_SEARCH_KIMI_ENABLED',
    'WEB_SEARCH_DEEPSEEK_ENABLED',
    'JINA_API_KEY',
    'JINA_BASE_URL',
    'JINA_MODELS',
    'JINA_ENABLED',
    'VIDEO_VEO_API_KEY',
    'VIDEO_VEO_BASE_URL',
    'VIDEO_VEO_MODELS',
  ]) {
    vi.stubEnv(name, '');
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadDeploymentLayer', () => {
  it('has no layer when nothing is configured', () => {
    expect(loadDeploymentLayer()).toEqual({ layer: null, legacy: false, notices: [] });
  });

  it('does not report legacy settings for a stock .env.example', () => {
    const template = fs.readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
    expect(deprecatedProviderSettings(parseEnv(template), new Set())).toEqual([]);
  });

  it('reports deprecated setting names without configuring a model', () => {
    vi.stubEnv('OPENAI_API_KEY', 'operator-secret');
    vi.stubEnv('DEFAULT_MODEL', 'openai:gpt-5.6');
    vi.stubEnv('MODEL_ROUTES', 'legacy-routes');
    vi.stubEnv('MODEL_FALLBACK', 'legacy-fallback');
    fs.writeFileSync(path.join(dir, 'server-providers.yml'), 'not even valid YAML: [');
    const { layer, notices } = loadDeploymentLayer();
    expect(layer).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(
      'DEFAULT_MODEL, MODEL_FALLBACK, MODEL_ROUTES, OPENAI_API_KEY, server-providers.yml',
    );
    expect(notices[0]).toContain('#migrating-from-the-legacy-configuration');
    expect(notices[0]).not.toMatch(/operator-secret|legacy-routes|legacy-fallback/);
  });

  it('keeps an un-migrated force-off entry and logs each with the switch that replaces it', async () => {
    vi.stubEnv('TTS_QWEN_ENABLED', '');
    vi.stubEnv('SEARXNG_ENABLED', '');
    fs.writeFileSync(
      path.join(dir, 'server-providers.yml'),
      'tts:\n  qwen-tts: { enabled: false }\nweb-search:\n  searxng: { enabled: false }\n',
    );
    const { layer, notices } = loadDeploymentLayer();
    expect(layer).toBeNull();
    expect(notices).toEqual([
      `${PROVIDER_MIGRATION_NOTICE} server-providers.yml tts.qwen-tts.enabled: false. Set TTS_QWEN_ENABLED=false instead, then delete server-providers.yml once every entry in it is migrated; until then this entry still turns the provider off unless TTS_QWEN_ENABLED is set to a value that turns it on (non-empty and not false, 0, no or off). Migration: ${PROVIDER_MIGRATION_URL}`,
      `${PROVIDER_MIGRATION_NOTICE} server-providers.yml web-search.searxng.enabled: false. Set SEARXNG_ENABLED=false instead, then delete server-providers.yml once every entry in it is migrated; until then this entry still turns the provider off unless SEARXNG_ENABLED is set to a value that turns it on (non-empty and not false, 0, no or off). Migration: ${PROVIDER_MIGRATION_URL}`,
    ]);
    expect(PROVIDER_MIGRATION_URL).toContain('#migrating-from-the-legacy-configuration');
    // The entries still turn the providers off (the switch is read once per module load).
    vi.resetModules();
    const { isServerProviderDisabled } = await import('@/lib/server/provider-config');
    expect(isServerProviderDisabled('tts', 'qwen-tts')).toBe(true);
    expect(isServerProviderDisabled('webSearch', 'searxng')).toBe(true);
  });

  it('still logs a force-off entry that a matching switch overrides', () => {
    vi.stubEnv('TTS_QWEN_ENABLED', 'true');
    fs.writeFileSync(
      path.join(dir, 'server-providers.yml'),
      'tts:\n  qwen-tts: { enabled: false }\n',
    );
    const { notices } = loadDeploymentLayer();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('server-providers.yml tts.qwen-tts.enabled: false.');
    expect(notices[0]).toContain('Set TTS_QWEN_ENABLED=false instead');
  });

  it('logs a force-off entry that no switch replaces', async () => {
    fs.writeFileSync(
      path.join(dir, 'server-providers.yml'),
      'tts:\n  not-a-provider: { enabled: false }\n',
    );
    const { notices } = loadDeploymentLayer();
    expect(notices).toEqual([
      `${PROVIDER_MIGRATION_NOTICE} server-providers.yml tts.not-a-provider.enabled: false. No environment variable replaces it: not-a-provider is not a built-in tts provider with an off switch. It still applies until server-providers.yml is deleted. Migration: ${PROVIDER_MIGRATION_URL}`,
    ]);
    // It fails closed: the entry still applies.
    vi.resetModules();
    const { isServerProviderDisabled } = await import('@/lib/server/provider-config');
    expect(isServerProviderDisabled('tts', 'not-a-provider')).toBe(true);
  });

  it.each([
    'providers:\n  openai: { enabled: false }\n',
    'web-search:\n  searxng: { enabled: true }\n',
  ])('warns when server-providers.yml contains ignored settings (%s)', (yaml) => {
    fs.writeFileSync(path.join(dir, 'server-providers.yml'), yaml);
    const { layer, notices } = loadDeploymentLayer();
    expect(layer).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Deprecated provider settings detected: server-providers.yml.');
    expect(notices.join(' ')).not.toContain('.enabled: false');
  });

  it('reports ignored settings and the force-off entry of the same provider separately', () => {
    vi.stubEnv('TTS_QWEN_ENABLED', '');
    fs.writeFileSync(
      path.join(dir, 'server-providers.yml'),
      'tts:\n  qwen-tts: { enabled: false, apiKey: example-key }\n',
    );
    const { notices } = loadDeploymentLayer();
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('Deprecated provider settings detected: server-providers.yml.');
    expect(notices[1]).toContain('server-providers.yml tts.qwen-tts.enabled: false.');
    expect(notices.join(' ')).not.toContain('example-key');
  });

  it('accepts an env variable referenced by openmaic.yml and warns about unused legacy settings', () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'operator-secret');
    vi.stubEnv('DEFAULT_MODEL', 'openai:gpt-5.6');
    fs.writeFileSync(
      path.join(dir, 'openmaic.yml'),
      [
        'providers:',
        '  ds:',
        '    preset: deepseek',
        '    apiKey: ${DEEPSEEK_API_KEY}',
        '    models: [deepseek-v4-pro]',
        'slots:',
        '  llm: ds:deepseek-v4-pro',
      ].join('\n'),
    );
    const { layer, notices } = loadDeploymentLayer();
    expect(layer?.config.slots).toEqual({ llm: 'ds:deepseek-v4-pro' });
    expect(layer?.config.providers?.ds?.apiKey).toBe('operator-secret');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('DEFAULT_MODEL');
    expect(notices[0]).not.toMatch(/DEEPSEEK_API_KEY|operator-secret/);
  });

  it('reports token-only Bedrock config until a Bedrock provider is declared', () => {
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'example-token');
    const legacy = loadDeploymentLayer();
    expect(legacy.layer).toBeNull();
    expect(legacy.notices.join(' ')).toContain('AWS_BEARER_TOKEN_BEDROCK');
    expect(legacy.notices.join(' ')).not.toContain('example-token');

    fs.writeFileSync(path.join(dir, 'openmaic.yml'), 'providers:\n  aws:\n    preset: bedrock\n');
    expect(loadDeploymentLayer().notices.join(' ')).not.toContain('AWS_BEARER_TOKEN_BEDROCK');
  });

  it('uses BEDROCK_REGION for a declared Bedrock provider without a migration warning', () => {
    vi.stubEnv('BEDROCK_REGION', 'us-west-2');
    expect(loadDeploymentLayer().notices.join(' ')).toContain('BEDROCK_REGION');
    fs.writeFileSync(path.join(dir, 'openmaic.yml'), 'providers:\n  aws:\n    preset: bedrock\n');
    const deployment = loadDeploymentLayer();
    expect(deployment.layer?.config.providers?.aws.preset).toBe('bedrock');
    expect(deployment.notices.join(' ')).not.toContain('BEDROCK_REGION');
  });

  it('warns about a legacy AliDocMind endpoint unless the deployment references it', () => {
    vi.stubEnv('ALIDOCMIND_BASE_URL', 'https://example.com');
    const old = loadDeploymentLayer();
    expect(old.layer).toBeNull();
    expect(old.notices.join(' ')).toContain('ALIDOCMIND_BASE_URL');
    expect(old.notices.join(' ')).not.toContain('https://example.com');
    fs.writeFileSync(
      path.join(dir, 'openmaic.yml'),
      [
        'providers:',
        '  docs:',
        '    preset: alidocmind',
        '    baseUrl: ${ALIDOCMIND_BASE_URL}',
      ].join('\n'),
    );
    const migrated = loadDeploymentLayer();
    expect(migrated.layer?.config.providers?.docs.baseUrl).toBe('https://example.com');
    expect(migrated.notices.join(' ')).not.toContain('ALIDOCMIND_BASE_URL');
  });

  it('leaves a retired Veo provider unused, with a notice, instead of refusing the file', () => {
    fs.writeFileSync(
      path.join(dir, 'openmaic.yml'),
      [
        'providers:',
        '  google-video:',
        '    preset: veo',
        '    apiKey: k',
        '  kling:',
        '    preset: kling',
        '    apiKey: k',
        'lock: [video]',
        'slots:',
        '  video: google-video:veo-3.1-generate-preview',
        '  image: null',
        '',
      ].join('\n'),
    );
    const { layer, notices } = loadDeploymentLayer();
    // The provider stays declared (the settings list it, so it can be
    // removed), but no slot resolves through it any more.
    expect(layer?.config.providers).toHaveProperty('google-video');
    expect(layer?.config.slots).toEqual({ image: null });
    expect(notices).toContainEqual(
      expect.stringMatching(
        /^providers\.google-video is not used: the Veo video provider was removed because Google shut down its Veo 3\.1 preview models on October 22, 2026\. Slots that named it follow their parents again/,
      ),
    );
  });

  it('says that the retired VIDEO_VEO_* variables are ignored', () => {
    vi.stubEnv('VIDEO_VEO_API_KEY', 'sk-veo');
    expect(loadDeploymentLayer()).toEqual({
      layer: null,
      legacy: false,
      notices: [
        'VIDEO_VEO_* is set but no longer used: the Veo video provider was removed because Google shut down its Veo 3.1 preview models on October 22, 2026',
      ],
    });
  });

  it.each([
    ['baidu', 'webSearch', 'baidu'],
    ['brave', 'webSearch', 'brave'],
    ['grok-image', 'image', 'grok-image:grok-imagine-image'],
    ['grok-video', 'video', 'grok-video:grok-imagine-video'],
    ['happyhorse', 'video', 'happyhorse:happyhorse-1.0-t2v'],
  ] as const)(
    'degrades retired %s provider safely instead of refusing openmaic.yml',
    (preset, slot, assignment) => {
      fs.writeFileSync(
        path.join(dir, 'openmaic.yml'),
        [
          'providers:',
          `  ${preset}:`,
          `    preset: ${preset}`,
          '    apiKey: k',
          'slots:',
          `  ${slot}: ${assignment}`,
          '',
        ].join('\n'),
      );
      const { layer, notices } = loadDeploymentLayer();
      expect(layer?.config.providers).toHaveProperty(preset);
      expect(layer?.config.slots).toEqual({});
      expect(notices).toContainEqual(
        expect.stringMatching(new RegExp(`^providers\\.${preset} is not used:`)),
      );
    },
  );

  it('does not mention the legacy configuration when there is none', () => {
    fs.writeFileSync(path.join(dir, 'custom.yml'), 'slots:\n  video: null\n');
    vi.stubEnv('OPENMAIC_CONFIG', 'custom.yml');
    expect(loadDeploymentLayer()).toEqual({
      layer: { source: 'deployment', config: { slots: { video: null } } },
      legacy: false,
      notices: [],
    });
  });
  it('names the YAML models key for every credentialed provider without a list', () => {
    fs.writeFileSync(
      path.join(dir, 'openmaic.yml'),
      `providers:
  chat:
    preset: openai
    apiKey: operator-chat
  speech:
    preset: openai-tts
    apiKey: operator-speech
  listed:
    preset: seedream
    apiKey: operator-image
    models: [listed-model]
  keyless:
    preset: ollama
`,
    );
    const warnings = loadDeploymentLayer().notices;
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('providers.chat.models');
    expect(warnings[1]).toContain('providers.speech.models');
    expect(warnings.join('\n')).not.toContain('operator-chat');
  });
});
