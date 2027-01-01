import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Runtime's boot is exercised for its model configuration check only.
// The Runtime's boot starts the background workers. Real ones keep polling the
// database after the file's tests end and log into a closing worker.
vi.mock('@/lib/server/guided-study/worker', () => ({ startGuidedRecovery: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/lifecycle-schedule', () => ({
  startLearningLifecycle: vi.fn(),
}));
vi.mock('@/lib/server/pbl-v3/execution-watchdog', () => ({
  startTeachingExecutionWatchdog: vi.fn(),
}));
vi.mock('@/lib/server/sandbox/checkpoint-collector', () => ({
  startCheckpointCollector: vi.fn(),
}));
vi.mock('@/lib/server/generation/run/runner', () => ({
  startGenerationRunner: () => ({ workerId: 'test', wake: () => {}, stop: async () => {} }),
}));
vi.mock('@/lib/server/materials/cleanup', () => ({
  startMaterialCleanup: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/legacy-classroom-import', () => ({
  startLegacyClassroomImport: () => ({ stop: async () => {} }),
}));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/persistence/asset-quota', () => ({ resolveAssetQuotaBytes: vi.fn() }));
vi.mock('@/lib/persistence/asset-pending-ttl', () => ({ resolveAssetPendingTtlMs: vi.fn() }));
const startAssetCollectorSchedule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: vi.fn(),
}));
vi.mock('@/lib/persistence/asset-collector-schedule', () => ({ startAssetCollectorSchedule }));
vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeConfigured: () => false,
  isAgentRuntimeEnabled: () => false,
  isServerPersistenceConfigured: () => false,
}));

let exit: ReturnType<typeof vi.spyOn>;
let stderr: string[];
let dir: string;

beforeEach(async () => {
  // The deployment configuration is loaded once per process; each case boots anew.
  (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
  stderr = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-boot-'));
  startAssetCollectorSchedule.mockReset();
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    callback?: () => void,
  ) => {
    stderr.push(String(chunk));
    callback?.();
    return true;
  }) as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.stubEnv('ANTHROPIC_BASE_URL', '');
  vi.stubEnv('JINA_API_KEY', '');
  vi.stubEnv('JINA_BASE_URL', '');
  vi.stubEnv('JINA_MODELS', '');
  vi.stubEnv('JINA_ENABLED', '');
  vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
  vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function configFile(text: string): string {
  const file = path.join(dir, 'openmaic.yml');
  fs.writeFileSync(file, text);
  return file;
}

describe('model configuration at boot', () => {
  it('exits the server when the configuration file is invalid, before anything starts', async () => {
    vi.stubEnv('OPENMAIC_CONFIG', configFile('slots:\n  llm: ghost:model\n'));
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).rejects.toThrow(/Invalid model configuration/);

    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/^\[boot\] Invalid server configuration; the server will not start:/);
    expect(stderr[0]).toContain('slots.llm: provider "ghost" is not declared under providers');
    expect(startAssetCollectorSchedule).not.toHaveBeenCalled();
  });

  it('boots unchanged without a configuration file', async () => {
    vi.stubEnv('OPENMAIC_CONFIG', '');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).resolves.toBeUndefined();

    expect(exit).not.toHaveBeenCalled();
    expect(startAssetCollectorSchedule).toHaveBeenCalledOnce();
  });

  it('reports MODEL_ROUTES at error level and completes startup without a config file', async () => {
    vi.stubEnv('OPENMAIC_CONFIG', '');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.stubEnv('MODEL_ROUTES', '{"scene-content":"openai:gpt-5.6"}');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    vi.stubEnv('LOG_LEVEL', 'error');
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(registerNode('standalone')).resolves.toBeUndefined();

    expect(exit).not.toHaveBeenCalled();
    expect(logError.mock.calls.flat().join(' ')).toContain(
      'Deprecated provider settings detected: MODEL_ROUTES',
    );
    expect(startAssetCollectorSchedule).toHaveBeenCalledOnce();
  });

  it('reports an un-migrated server-providers.yml force-off entry at error level and completes startup', async () => {
    vi.stubEnv('OPENMAIC_CONFIG', '');
    vi.stubEnv('TTS_AZURE_ENABLED', '');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    // The retired file is looked up in the working directory, not via OPENMAIC_CONFIG.
    fs.writeFileSync(
      path.join(dir, 'server-providers.yml'),
      'tts:\n  azure-tts: { enabled: false }\n',
    );
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    vi.stubEnv('LOG_LEVEL', 'error');
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(registerNode('standalone')).resolves.toBeUndefined();

    expect(exit).not.toHaveBeenCalled();
    const logged = logError.mock.calls.flat().join(' ');
    expect(logged).toContain(
      'Deprecated provider settings detected: server-providers.yml tts.azure-tts.enabled: false.',
    );
    expect(logged).toContain('Set TTS_AZURE_ENABLED=false instead');
    expect(startAssetCollectorSchedule).toHaveBeenCalledOnce();
  });

  it('boots with MODEL_ROUTES left over next to a configuration file', async () => {
    vi.stubEnv('MODEL_ROUTES', '{"scene-content":"openai:gpt-5.6"}');
    vi.stubEnv('OPENMAIC_CONFIG', configFile('slots:\n  video: null\n'));
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).resolves.toBeUndefined();

    expect(exit).not.toHaveBeenCalled();
  });

  it('boots with a valid configuration file', async () => {
    vi.stubEnv('MINIMAX_API_KEY', 'sk-test');
    vi.stubEnv(
      'OPENMAIC_CONFIG',
      configFile(
        'providers:\n  minimax:\n    preset: minimax\n    apiKey: ${MINIMAX_API_KEY}\nslots:\n  llm: minimax:MiniMax-M3\n',
      ),
    );
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).resolves.toBeUndefined();

    expect(exit).not.toHaveBeenCalled();
    expect(startAssetCollectorSchedule).toHaveBeenCalledOnce();
  });
});
