import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { serverDataRoot } from '@/lib/server/runtime/data-root';
import { startBackgroundWorkers } from '@/lib/server/runtime/workers';
import { migrateLocal } from '@/launcher/migrate';

vi.mock('@/lib/server/legacy-classroom-import', () => ({ startLegacyClassroomImport: vi.fn() }));
vi.mock('@/lib/persistence/asset-collector-schedule', () => ({
  startAssetCollectorSchedule: vi.fn(),
}));
vi.mock('@/lib/server/sandbox/checkpoint-collector', () => ({ startCheckpointCollector: vi.fn() }));
vi.mock('@/lib/server/guided-study/worker', () => ({ startGuidedRecovery: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/lifecycle-schedule', () => ({ startLearningLifecycle: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/execution-watchdog', () => ({
  startTeachingExecutionWatchdog: vi.fn(),
}));
vi.mock('@/lib/server/generation/run/runner', () => ({
  startGenerationRunner() {
    throw new Error('runner unavailable');
  },
}));
vi.mock('@/lib/config/feature-flags', () => ({
  isServerPersistenceConfigured: () => false,
  isAgentRuntimeConfigured: () => false,
}));
vi.mock('@/lib/server/render-service', () => ({ isRenderServiceConfigured: () => false }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('only requires every configured worker in a managed process', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const retire = async () => {};
  await startBackgroundWorkers({}, retire, () => false);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Generation runner'), expect.any(Error));
  await expect(startBackgroundWorkers({}, retire, () => false, true)).rejects.toThrow(
    'runner unavailable',
  );
});

it('keeps the deployment data root without the managed preload and rejects TCP migration targets', async () => {
  vi.stubEnv('OPENMAIC_PROCESS_DIR', '/untrusted');
  vi.stubEnv('DATABASE_URL', 'postgresql://user@postgres:5432/openmaic');
  expect(serverDataRoot()).toBe(join(process.cwd(), 'data'));
  await expect(migrateLocal(process.env.DATABASE_URL!)).rejects.toThrow(
    'managed PostgreSQL socket',
  );
});
