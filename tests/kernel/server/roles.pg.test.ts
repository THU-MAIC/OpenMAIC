/** An `api` process on PostgreSQL: its streams follow work it does not run. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/server/runtime/workers', () => ({ startBackgroundWorkers: vi.fn() }));
vi.mock('@/lib/persistence/schema-boot-check', async (original) => ({
  ...(await original<typeof import('@/lib/persistence/schema-boot-check')>()),
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: vi.fn(),
}));

import { readFrames, type NotificationFrame } from '@/runtime/contract/generated/sdk';
import { startBackgroundWorkers } from '@/lib/server/runtime/workers';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { startRuntime, type RuntimeHandle } from '@/runtime/start';

import { bootKernel, MODEL_CONFIG, type Kernel } from './_kernel';

describe.skipIf(!process.env.PG_CONTRACT_URL)('OPENMAIC_RUNTIME_ROLE=api', () => {
  let kernel: Kernel;
  let api: RuntimeHandle;

  beforeAll(async () => {
    vi.stubEnv('ACCESS_CODE', undefined);
    kernel = await bootKernel('openmaic_kernel_roles_test');
    setDeploymentConfigForTests(MODEL_CONFIG);
    // The shutdown on a signal is this process's own here.
    const once = vi.spyOn(process, 'once').mockReturnValue(process);
    const on = vi.spyOn(process, 'on').mockReturnValue(process);
    api = await startRuntime({
      env: { OPENMAIC_RUNTIME_ROLE: 'api', OPENMAIC_RUNTIME_PUBLIC: 'true' },
    });
    once.mockRestore();
    on.mockRestore();
  });
  afterAll(async () => {
    await api?.close();
    setDeploymentConfigForTests();
    await kernel?.close();
    vi.unstubAllEnvs();
  });

  it('is ready with the database, and starts no worker', async () => {
    expect((await fetch(`${api.url}/api/health/ready`)).status).toBe(200);
    expect(startBackgroundWorkers).not.toHaveBeenCalled();
  });

  it('tells an open stream about a change made through another process', async () => {
    const first = await fetch(`${api.url}/api/v1/capabilities`);
    const cookie = first.headers.getSetCookie()[0]!.split(';')[0]!;
    const { ownerId } = (await first.json()).principal;
    // The connection that listens: the last thing it sent is its self-check.
    const listening = async () => {
      const { rows } = await kernel.pool.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND query ~* '(^LISTEN|pg_notify)'`,
      );
      return rows.length;
    };
    expect(await listening()).toBe(0);

    const stream = await fetch(`${api.url}/api/v1/notifications`, { headers: { cookie } });
    const frames = readFrames<NotificationFrame>(stream)[Symbol.asyncIterator]();
    expect((await frames.next()).value).toMatchObject({ type: 'caught_up' });
    await vi.waitFor(async () => expect(await listening()).toBe(1));

    const { resource } = await kernel
      .as(ownerId)
      .startGeneration({ idempotencyKey: 'a', body: { requirement: 'Teach photosynthesis' } });
    expect((await frames.next()).value).toMatchObject({
      type: 'resource_changed',
      resource: { id: resource.id },
    });
    await frames.return?.();
  });
});
