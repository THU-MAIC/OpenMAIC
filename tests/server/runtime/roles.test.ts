import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { register } from '@/instrumentation';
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

it.each([
  ['the URL', { OPENMAIC_RUNTIME_SERVICE_KEY: 'k'.repeat(40) }, 'needs OPENMAIC_RUNTIME_URL.'],
  [
    'the key',
    { OPENMAIC_RUNTIME_URL: 'http://127.0.0.1:4000' },
    'needs OPENMAIC_RUNTIME_SERVICE_KEY.',
  ],
  ['both', {}, 'needs OPENMAIC_RUNTIME_URL and OPENMAIC_RUNTIME_SERVICE_KEY.'],
])(
  'refuses to start the web server without %s, and says what to set',
  async (_name, env, message) => {
    vi.stubEnv('OPENMAIC_RUNTIME_URL', undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', undefined);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    await expect(register()).rejects.toThrow(message);
    expect(exitOnBootFailure).toHaveBeenCalledOnce();
    // `pnpm runtime` itself needs neither.
    await registerNode('standalone');
  },
);

it('keeps schema checks and shutdown in Next, and the workers in the Runtime', async () => {
  await register();
  expect(startBackgroundWorkers).not.toHaveBeenCalled();
  expect(startSchemaBootCheck).toHaveBeenCalledOnce();
  expect(startRuntimeSchemaMonitor).toHaveBeenCalledOnce();
  expect(process.once).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

  await registerNode('standalone');
  expect(startBackgroundWorkers).toHaveBeenCalledOnce();
  expect(startRuntimeSchemaMonitor).toHaveBeenCalledTimes(2);
});
