import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Runtime's boot is driven for whether it starts the material backfill; every
// other startup step is stubbed.
const runtime = vi.hoisted(() => ({ configured: true }));
const migrateOwnerMaterialsToPool = vi.hoisted(() => vi.fn());
const removeDeletedOriginals = vi.hoisted(() => vi.fn());
// The PBL and sandbox schedules belong to other boot tests and must not start here.
vi.mock('@/lib/server/guided-study/worker', () => ({ startGuidedRecovery: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/lifecycle-schedule', () => ({
  startLearningLifecycle: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/pbl-v3/execution-watchdog', () => ({
  startTeachingExecutionWatchdog: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/sandbox/checkpoint-collector', () => ({
  startCheckpointCollector: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/persistence/asset-quota', () => ({ resolveAssetQuotaBytes: vi.fn() }));
vi.mock('@/lib/persistence/asset-pending-ttl', () => ({ resolveAssetPendingTtlMs: vi.fn() }));
vi.mock('@/lib/persistence/asset-collector-schedule', () => ({
  startAssetCollectorSchedule: () => ({ stop: async () => undefined }),
}));
// These background tasks belong to other boot tests and must not start here.
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: async () => undefined,
  startRuntimeSchemaMonitor: () => ({ stop: () => undefined }),
}));
vi.mock('@/lib/server/instance-secret-check', () => ({
  warnAboutInstanceSecret: async () => undefined,
}));
vi.mock('@/lib/server/legacy-classroom-import', () => ({
  startLegacyClassroomImport: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/generation/run/runner', () => ({
  startGenerationRunner: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/materials/cleanup', () => ({
  startMaterialCleanup: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeConfigured: () => runtime.configured,
}));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  startAgentEventNotifyBus: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/agent-runtime/runner', () => ({
  startAgentRunner: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/material-extraction/runner', () => ({
  startMaterialExtractionRunner: () => ({ stop: async () => undefined }),
}));
vi.mock('@/lib/server/material-extraction/owner-extraction', () => ({
  startOwnerExtractionRunner: () => ({ stop: async () => ({ drained: true, running: 0 }) }),
}));
vi.mock('@/lib/server/materials/migrate-to-pool', () => ({
  migrateOwnerMaterialsToPool,
  removeDeletedOriginals,
}));

beforeEach(() => {
  runtime.configured = true;
  migrateOwnerMaterialsToPool.mockReset();
  migrateOwnerMaterialsToPool.mockResolvedValue({ scanned: 0 });
  removeDeletedOriginals.mockReset();
  removeDeletedOriginals.mockResolvedValue({ scanned: 0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
  vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Let the fire-and-forget pass the boot starts get to its first call. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the material backfill at startup', () => {
  it('does not run unless an operator turns it on', async () => {
    vi.stubEnv('MATERIALS_POOL_BACKFILL', '');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');
    await settle();

    expect(migrateOwnerMaterialsToPool).not.toHaveBeenCalled();
  });

  it('runs one pass when it is turned on and the agent runtime is configured', async () => {
    vi.stubEnv('MATERIALS_POOL_BACKFILL', '1');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');
    await settle();

    expect(migrateOwnerMaterialsToPool).toHaveBeenCalledOnce();
  });

  it('does not run without the agent runtime, even when turned on', async () => {
    vi.stubEnv('MATERIALS_POOL_BACKFILL', '1');
    runtime.configured = false;
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');
    await settle();

    expect(migrateOwnerMaterialsToPool).not.toHaveBeenCalled();
  });

  it('only the exact value 1 turns it on', async () => {
    vi.stubEnv('MATERIALS_POOL_BACKFILL', 'true');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');
    await settle();

    expect(migrateOwnerMaterialsToPool).not.toHaveBeenCalled();
  });

  it('does not let a failed pass fail the start', async () => {
    vi.stubEnv('MATERIALS_POOL_BACKFILL', '1');
    migrateOwnerMaterialsToPool.mockRejectedValue(new Error('database unavailable'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).resolves.toBeUndefined();
    await settle();

    expect(error).toHaveBeenCalledWith('[material-backfill] pass failed', expect.any(Error));
  });
});

describe('the cleanup pass for deleted sources at startup', () => {
  it.each(['', '1'])('runs one pass whatever the backfill flag (%j)', async (flag) => {
    vi.stubEnv('MATERIALS_POOL_BACKFILL', flag);
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');
    await settle();

    expect(removeDeletedOriginals).toHaveBeenCalledOnce();
  });

  it('does not run without the agent runtime', async () => {
    runtime.configured = false;
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');
    await settle();

    expect(removeDeletedOriginals).not.toHaveBeenCalled();
  });

  it('does not let a failed pass fail the start', async () => {
    removeDeletedOriginals.mockRejectedValue(new Error('database unavailable'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await expect(registerNode('standalone')).resolves.toBeUndefined();
    await settle();

    expect(error).toHaveBeenCalledWith('[material-delete] cleanup pass failed', expect.any(Error));
  });
});
