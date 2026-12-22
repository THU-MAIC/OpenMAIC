import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { register } from '@/instrumentation';
import { startEmbeddedRuntime } from '@/runtime/embedded';
import { exitOnBootFailure } from '@/lib/server/boot-failure';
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
  expect(startEmbeddedRuntime).toHaveBeenCalledOnce();
});

it('stops the process when the embedded Runtime cannot start', async () => {
  const failure = new Error('no port');
  vi.mocked(startEmbeddedRuntime).mockRejectedValueOnce(failure);
  await expect(register()).rejects.toBe(failure);
  expect(exitOnBootFailure).toHaveBeenCalledWith(failure);
});

it.each([
  ['the URL', { OPENMAIC_RUNTIME_SERVICE_KEY: 'k'.repeat(40) }, 'needs OPENMAIC_RUNTIME_URL.'],
  [
    'the key',
    { OPENMAIC_RUNTIME_URL: 'http://127.0.0.1:4000' },
    'needs OPENMAIC_RUNTIME_SERVICE_KEY.',
  ],
  ['both', {}, 'needs OPENMAIC_RUNTIME_URL and OPENMAIC_RUNTIME_SERVICE_KEY.'],
])('refuses external mode without %s, and says what to set', async (_name, env, message) => {
  vi.stubEnv('OPENMAIC_RUNTIME_MODE', 'external');
  vi.stubEnv('OPENMAIC_RUNTIME_URL', undefined);
  vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  await expect(register()).rejects.toThrow(message);
  expect(exitOnBootFailure).toHaveBeenCalledOnce();
  // `pnpm runtime` itself needs neither.
  await registerNode('standalone');
});

it('keeps schema checks and shutdown in Next when only the standalone process runs workers', async () => {
  vi.stubEnv('OPENMAIC_RUNTIME_MODE', 'external');
  vi.stubEnv('OPENMAIC_RUNTIME_URL', 'http://127.0.0.1:4000');
  vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', 'k'.repeat(40));
  await register();
  expect(startEmbeddedRuntime).not.toHaveBeenCalled();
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
