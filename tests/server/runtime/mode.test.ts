import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { register } from '@/instrumentation';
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
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('DATABASE_URL', 'postgres://boot/openmaic');
  vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
  vi.spyOn(process, 'once').mockReturnValue(process);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([undefined, '', 'embedded'])('starts workers in Next with mode %s', async (mode) => {
  vi.stubEnv('OPENMAIC_RUNTIME_MODE', mode);
  await register();
  expect(startBackgroundWorkers).toHaveBeenCalledOnce();
});

it('keeps schema checks and shutdown in Next when only the standalone process runs workers', async () => {
  vi.stubEnv('OPENMAIC_RUNTIME_MODE', 'external');
  await register();
  expect(startBackgroundWorkers).not.toHaveBeenCalled();
  expect(startSchemaBootCheck).toHaveBeenCalledOnce();
  expect(startRuntimeSchemaMonitor).toHaveBeenCalledOnce();
  expect(process.once).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

  await registerNode('standalone');
  expect(startBackgroundWorkers).toHaveBeenCalledOnce();
  expect(startRuntimeSchemaMonitor).toHaveBeenCalledTimes(2);
});

it('rejects a misspelled mode before starting workers', async () => {
  vi.stubEnv('OPENMAIC_RUNTIME_MODE', 'externl');
  await expect(register()).rejects.toThrow('OPENMAIC_RUNTIME_MODE');
  expect(startBackgroundWorkers).not.toHaveBeenCalled();
});
