import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Runtime's boot is driven for the owner-level extraction runner: it starts
// wherever uploads are served, and shutdown waits for it before closing the pool. Every
// other startup step is stubbed.
const runtime = vi.hoisted(() => ({ configured: true, persistence: true }));
const order = vi.hoisted(() => [] as string[]);
const owner = vi.hoisted(() => ({
  start: vi.fn(),
  outcome: { drained: true, running: 0 },
}));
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
vi.mock('@/lib/server/materials/migrate-to-pool', () => ({
  migrateOwnerMaterialsToPool: async () => ({ scanned: 0 }),
  removeDeletedOriginals: async () => ({ scanned: 0 }),
}));
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeConfigured: () => runtime.configured,
  isServerPersistenceConfigured: () => runtime.persistence,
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
  startOwnerExtractionRunner: () => {
    owner.start();
    return {
      stop: async () => {
        // Slower than everything else, so the pool would close first if
        // shutdown did not wait.
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('owner-extraction stopped');
        return owner.outcome;
      },
    };
  },
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({
    pool: {
      end: async () => {
        order.push('pool ended');
      },
    },
  }),
}));

beforeEach(() => {
  runtime.configured = true;
  runtime.persistence = true;
  order.length = 0;
  owner.start.mockReset();
  owner.outcome = { drained: true, running: 0 };
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
  vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
  vi.stubEnv('MATERIALS_POOL_BACKFILL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The Runtime's boot, with the shutdown it installs for SIGTERM. */
async function boot(): Promise<() => Promise<void>> {
  let onTerm: (() => void) | undefined;
  vi.spyOn(process, 'once').mockImplementation(((signal: string, listener: () => void) => {
    if (signal === 'SIGTERM') onTerm = listener;
    return process;
  }) as never);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const { registerNode } = await import('@/lib/server/instrumentation-node');
  await registerNode('standalone');
  return async () => {
    onTerm!();
    // Another listener asks to exit; the hold defers that
    // until the shutdown is done, then restores process.exit.
    (process.exit as (code: number) => void)(143);
    for (let attempt = 0; attempt < 100 && process.exit !== exit; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // A hold still pending would exit later, outside this test.
    expect(process.exit).toBe(exit);
  };
}

describe('owner-level extraction at startup and shutdown', () => {
  it.each([true, false])('starts with the workbench on: %s', async (configured) => {
    runtime.configured = configured;
    await boot();
    expect(owner.start).toHaveBeenCalledOnce();
  });

  it('does not start without server persistence', async () => {
    runtime.persistence = false;
    await boot();
    expect(owner.start).not.toHaveBeenCalled();
  });

  it('closes the pool only after the runner stopped', async () => {
    const shutdown = await boot();
    await shutdown();
    expect(order).toEqual(['owner-extraction stopped', 'pool ended']);
  });

  it('says so when runs were still going, and still shuts down', async () => {
    owner.outcome = { drained: false, running: 2 };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const shutdown = await boot();
    await shutdown();
    expect(warn).toHaveBeenCalledWith(
      '[instrumentation] Owner extraction not drained: 2 run(s) still going',
    );
    expect(order).toEqual(['owner-extraction stopped', 'pool ended']);
  });
});
