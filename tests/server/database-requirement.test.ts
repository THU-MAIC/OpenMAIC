import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DATABASE_URL_REQUIRED_MESSAGE,
  requireDatabaseUrl,
} from '@/lib/server/database-requirement';

// The Runtime's boot is exercised for its database requirement only.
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
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeConfigured: () => false,
  isServerPersistenceConfigured: () => false,
}));

let exit: ReturnType<typeof vi.spyOn>;
let stderr: string[];

beforeEach(() => {
  stderr = [];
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
  vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the database requirement', () => {
  it.each([undefined, '', '   '])('refuses DATABASE_URL=%j', (value) => {
    expect(() => requireDatabaseUrl({ DATABASE_URL: value })).toThrow(
      DATABASE_URL_REQUIRED_MESSAGE,
    );
  });

  it('accepts a configured DATABASE_URL', () => {
    expect(() => requireDatabaseUrl({ DATABASE_URL: 'postgres://db/openmaic' })).not.toThrow();
  });

  it('names the fix for development and for a deployment', () => {
    expect(DATABASE_URL_REQUIRED_MESSAGE).toMatch(/DATABASE_URL is not set/);
    expect(DATABASE_URL_REQUIRED_MESSAGE).toMatch(/pnpm db:up/);
    expect(DATABASE_URL_REQUIRED_MESSAGE).toMatch(/docker compose up/);
  });

  it('exits the server at boot without DATABASE_URL, before anything starts', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).rejects.toThrow(/DATABASE_URL is not set/);

    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(
      /^\[boot\] Invalid server configuration; the server will not start: DATABASE_URL is not set\./,
    );
    expect(stderr[0]).toContain('pnpm db:up');
    expect(startAssetCollectorSchedule).not.toHaveBeenCalled();
  });

  it('boots with DATABASE_URL set', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).resolves.toBeUndefined();

    expect(exit).not.toHaveBeenCalled();
    expect(startAssetCollectorSchedule).toHaveBeenCalledOnce();
  });
});
