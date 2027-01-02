import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { registerNode } from '@/lib/server/instrumentation-node';
import { startBackgroundWorkers } from '@/lib/server/runtime/workers';
import {
  startRuntimeSchemaMonitor,
  startSchemaBootCheck,
} from '@/lib/persistence/schema-boot-check';

vi.mock('@/lib/server/runtime/workers', () => ({ startBackgroundWorkers: vi.fn() }));
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: vi.fn(),
}));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/server/boot-failure', () => ({ exitOnBootFailure: vi.fn() }));

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
  vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
  vi.spyOn(process, 'once').mockReturnValue(process);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  ['standalone', true],
  ['worker', true],
  ['api', false],
] as const)('%s checks the schema and shuts down, with workers: %s', async (role, workers) => {
  await registerNode(role);
  expect(startBackgroundWorkers).toHaveBeenCalledTimes(workers ? 1 : 0);
  expect(startSchemaBootCheck).toHaveBeenCalledOnce();
  expect(startRuntimeSchemaMonitor).toHaveBeenCalledOnce();
  expect(process.once).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
});
