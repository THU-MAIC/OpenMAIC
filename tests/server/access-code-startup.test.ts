import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  resetAccessCodeWarningForTests,
  warnIfAccessCodeIsShort,
  warnIfAccessCodeIsUnset,
} from '@/lib/server/access-code-warning';

// Startup warnings must not include failures from background database scans.
vi.mock('@/lib/server/runtime/workers', () => ({ startBackgroundWorkers: vi.fn() }));
vi.mock('@/lib/persistence/asset-quota', () => ({ resolveAssetQuotaBytes: vi.fn() }));
vi.mock('@/lib/persistence/asset-pending-ttl', () => ({ resolveAssetPendingTtlMs: vi.fn() }));
vi.mock('@/lib/persistence/schema-boot-check', () => ({
  startSchemaBootCheck: vi.fn(),
  startRuntimeSchemaMonitor: vi.fn(),
}));
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
// Model notices are covered by model-config/boot; only the access-code warning is observed here.
vi.mock('@/lib/server/model-config/runtime', () => ({ deploymentConfig: vi.fn() }));
vi.mock('@/lib/server/instance-secret-check', () => ({ warnAboutInstanceSecret: vi.fn() }));
vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeConfigured: () => false,
  isServerPersistenceConfigured: () => false,
}));

beforeEach(() => {
  resetAccessCodeWarningForTests();
  vi.stubEnv('LOG_LEVEL', 'warn');
  vi.stubEnv('ACCESS_CODE', undefined);
  // registerNode() refuses to boot without a database; these cases start past it.
  vi.stubEnv('DATABASE_URL', 'postgres://access-code-test/openmaic');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Avoid installing shutdown listeners in the test process.
  vi.spyOn(process, 'on').mockReturnValue(process);
  vi.spyOn(process.stdout, 'on').mockReturnValue(process.stdout);
  vi.spyOn(process.stderr, 'on').mockReturnValue(process.stderr);
  vi.spyOn(process, 'once').mockReturnValue(process);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('missing access-code startup warning', () => {
  it.each([undefined, ''])('warns once when ACCESS_CODE is %j', (code) => {
    warnIfAccessCodeIsUnset(code);
    warnIfAccessCodeIsUnset(code);

    expect(console.warn).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('ACCESS_CODE is not set. The access-code gate is disabled'),
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('before exposing this server to a network'),
    );
  });

  it.each(['long-random-code-for-test', ' '])(
    'does not warn or disclose a configured code (%j)',
    (code) => {
      // Whitespace is a configured code according to middleware, too.
      warnIfAccessCodeIsUnset(code);
      expect(console.warn).not.toHaveBeenCalled();
    },
  );

  it('does not suppress the independent short-code warning', () => {
    warnIfAccessCodeIsUnset(undefined);
    warnIfAccessCodeIsShort('short-secret');
    warnIfAccessCodeIsShort('short-secret');

    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining('shorter than 16'));
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('short-secret');
  });

  it.each(['0.0.0.0', '::', 'localhost', undefined])(
    'warns during Node startup without relying on HOSTNAME=%j',
    async (hostname) => {
      vi.stubEnv('HOSTNAME', hostname);
      const { registerNode } = await import('@/lib/server/instrumentation-node');

      await registerNode('standalone');
      await registerNode('standalone');

      expect(console.warn).toHaveBeenCalledOnce();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ACCESS_CODE is not set'));
    },
  );

  it('does not warn at startup when the code is configured', async () => {
    vi.stubEnv('ACCESS_CODE', 'long-random-code-for-test');
    const { registerNode } = await import('@/lib/server/instrumentation-node');

    await registerNode('standalone');

    expect(console.warn).not.toHaveBeenCalled();
  });
});
