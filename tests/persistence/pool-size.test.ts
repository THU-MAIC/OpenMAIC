import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolvePersistencePoolMax } from '@/lib/persistence/pool-size';
import { defaultPersistencePool } from '@/lib/persistence/server-provider';

const inWebServer = () => vi.stubEnv('NEXT_RUNTIME', 'nodejs');
const inRuntime = () => vi.stubEnv('NEXT_RUNTIME', undefined);

afterEach(() => vi.unstubAllEnvs());

describe('the size of the persistence pool', () => {
  it.each([undefined, '', ' '])('is 10 in both processes when it is %j', (value) => {
    vi.stubEnv('PG_POOL_MAX', value);
    vi.stubEnv('OPENMAIC_RUNTIME_PG_POOL_MAX', value);
    inWebServer();
    expect(resolvePersistencePoolMax()).toBe(10);
    inRuntime();
    expect(resolvePersistencePoolMax()).toBe(10);
  });

  it('is PG_POOL_MAX in both, unless the Runtime has its own', () => {
    vi.stubEnv('PG_POOL_MAX', '40');
    inRuntime();
    expect(resolvePersistencePoolMax()).toBe(40);
    vi.stubEnv('OPENMAIC_RUNTIME_PG_POOL_MAX', '25');
    expect(resolvePersistencePoolMax()).toBe(25);
    inWebServer();
    expect(resolvePersistencePoolMax()).toBe(40);
  });

  it.each(['0', '4', '-1', '2.5', '1e2', 'many', '100000'])(
    'refuses %j, naming the setting',
    (value) => {
      inRuntime();
      vi.stubEnv('PG_POOL_MAX', value);
      expect(resolvePersistencePoolMax).toThrow(/^PG_POOL_MAX must be/);
      vi.stubEnv('OPENMAIC_RUNTIME_PG_POOL_MAX', value);
      expect(resolvePersistencePoolMax).toThrow(/^OPENMAIC_RUNTIME_PG_POOL_MAX must be/);
    },
  );

  it('may be as small as 5', () => {
    vi.stubEnv('PG_POOL_MAX', '5');
    expect(resolvePersistencePoolMax()).toBe(5);
  });

  it('is what the pool is opened with', async () => {
    vi.stubEnv('PG_POOL_MAX', '33');
    const pool = defaultPersistencePool('postgres://localhost/unused');
    expect(pool.options.max).toBe(33);
    await pool.end();
  });
});
