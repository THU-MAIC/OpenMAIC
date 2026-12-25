import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { nodePostgresTransaction } from '@/lib/server/agent-runtime/store';
import type { ServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { CheckpointStorage } from '@/lib/server/sandbox/checkpoint-storage';
import { SandboxStore } from '@/lib/server/sandbox/store';
import { migrateLocal } from '@/launcher/migrate';
import { backup, openInstance } from '@/launcher/postgres/instance';
import { transport } from '@/launcher/postgres/server';
import { address, remove } from './system';

vi.mock('server-only', () => ({}));
const bin = process.env.OPENMAIC_TEST_PG_BIN!;
if (!bin && process.env.STORAGE_PG_CONTRACT_REQUIRED === '1')
  throw new Error('Missing OPENMAIC_TEST_PG_BIN');
const managed = Symbol.for('openmaic.local.data');
const state = globalThis as Record<symbol, unknown>;
type Server = Pick<
  Awaited<ReturnType<typeof openInstance>>,
  'directory' | 'databaseUrl' | 'instanceSecret'
>;

describe.skipIf(!bin)('local project checkpoints', { timeout: 60000 }, () => {
  let base: string;
  let home: string;
  const options = () => ({ home, bin, owner: 'test' });
  const fresh = () => fs.mkdtempSync(join(base, 'home-'));
  const files = (root: string) =>
    fs
      .readdirSync(join(root, 'checkpoints'), { recursive: true, encoding: 'utf8' })
      .filter((name) => fs.statSync(join(root, 'checkpoints', name)).isFile());

  beforeAll(async () => {
    base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'projects-')));
    fs.mkdirSync(join(base, 'workspaces'));
    home = fresh();
    const server = await openInstance(options(), 'create');
    await migrateLocal(server.databaseUrl);
    await server.stop();
  }, 60000);
  afterEach(() => {
    delete state[managed];
    vi.unstubAllEnvs();
  });
  afterAll(() => {
    if (base) remove(base);
  });

  /** A separate application process, as after a real restart. */
  function application(server: Server, phase: string, study?: string) {
    const child = fork(
      'tests/launcher/project.ts',
      [phase, join(server.directory, 'app-data'), join(base, 'workspaces')].concat(study ?? []),
      {
        execArgv: ['--import', 'tsx', '--import', './eval/shared/node-conditions.mjs'],
        silent: true,
        env: {
          PATH: process.env.PATH,
          HOME: base,
          NODE_ENV: 'test',
          DATABASE_URL: server.databaseUrl,
          OPENMAIC_SECRET_KEY: server.instanceSecret,
          OPENMAIC_AGENT_RUNTIME_ENABLED: 'true',
          OPENMAIC_SANDBOX_PROVIDER: 'e2b-compatible',
          OPENMAIC_SANDBOX_CONNECTION_ID: 'stand-in',
          OPENMAIC_SANDBOX_API_KEY: 'stand-in',
          OPENMAIC_SANDBOX_TEMPLATE: 'stand-in',
        },
      },
    );
    const exit = once(child, 'exit');
    const result = Promise.race([
      once(child, 'message').then(([message]) => message),
      exit.then(() => Promise.reject(new Error('Project process ended without a result'))),
    ]);
    return { child, exit, result };
  }
  async function run(server: Server, phase: string, study?: string) {
    const { exit, result } = application(server, phase, study);
    const message = await result;
    await exit;
    expect(message.error).toBeUndefined();
    return message;
  }

  it('resumes a study after a power cut and again from a cold backup', async () => {
    let server = await openInstance(options());
    const root = server.directory;
    const { id } = await run(server, 'save').finally(() => server.stop());
    expect(files(root)).toHaveLength(1);

    // Kill the manager, PostgreSQL and the application between write and publication.
    const manager = fork('tests/launcher/contender.ts', [home, bin], {
      execArgv: ['--import', 'tsx'],
    });
    expect((await once(manager, 'message'))[0]).toBe('opened');
    const read = (path: string) => fs.readFileSync(join(home, path), 'utf8');
    const interrupted = application(
      {
        directory: root,
        databaseUrl: transport.url(address(home), read('instance/keys/app')),
        instanceSecret: read('instance/keys/instance-secret.key'),
      },
      'interrupt',
      id,
    );
    expect(await interrupted.result).toEqual({ writing: true });
    const postmaster = Number(read('instance/pg/postmaster.pid').split('\n')[0]);
    const stopped = once(manager, 'exit');
    for (const pid of [manager.pid!, postmaster, interrupted.child.pid!])
      process.kill(pid, 'SIGKILL');
    await Promise.all([stopped, interrupted.exit]);
    await vi.waitFor(() => expect(() => process.kill(postmaster, 0)).toThrow(), { timeout: 5000 });
    expect(files(root).filter((name) => /sha256-[a-f0-9]{64}\./.test(name))).toHaveLength(1);

    for (const name of fs.readdirSync(join(base, 'workspaces')))
      fs.unlinkSync(join(base, 'workspaces', name));
    server = await openInstance(options());
    const resumed = { id, replaced: true, plan: 'Saved plan', revision: 1 };
    try {
      expect(await run(server, 'resume', id)).toEqual({ ...resumed, foreign: 'PBL_NOT_FOUND' });
      const db = new Pool({ connectionString: server.databaseUrl });
      try {
        state[managed] = join(server.directory, 'app-data');
        await db.query(
          "UPDATE sandbox_checkpoint_objects SET updated_at=now()-interval '25 hours'",
        );
        const { storage } = access(db);
        expect(await storage.collect()).toEqual({ collected: 1, deferred: 0 });
        expect(files(server.directory)).toHaveLength(1);
      } finally {
        await db.end();
      }
    } finally {
      await server.stop();
    }

    const copy = join(base, 'backup');
    backup(options(), copy);
    fs.rmSync(join(base, 'workspaces'), { recursive: true });
    fs.mkdirSync(join(base, 'workspaces'));
    const restored = await openInstance({ ...options(), home: fresh() }, { restoreFrom: copy });
    try {
      expect(await run(restored, 'resume', id)).toMatchObject(resumed);
    } finally {
      await restored.stop();
    }
  });

  function access(pool: Pool) {
    const persistence = {
      pool,
      withTransaction: nodePostgresTransaction(pool),
    } as unknown as ServerPersistenceProvider;
    const store = Reflect.construct(SandboxStore, [persistence]) as SandboxStore;
    return { store, storage: new CheckpointStorage(persistence, store.exclusive.bind(store)) };
  }

  it('keeps the existing quota, revision and collection rules and pins each object to its backend', async () => {
    const server = await openInstance(options());
    const root = server.directory;
    const pool = new Pool({ connectionString: server.databaseUrl });
    try {
      const { store, storage } = access(pool);
      const row = (
        await store.reserve({
          ownerId: 'local',
          id: randomUUID(),
          workspaceId: 'plain',
          fingerprint: 'test',
          maxActive: 50,
          maxActiveTotal: 50,
          profile: 'code',
        })
      ).row;
      const save = (revision: number, text: string) =>
        store.exclusive(row.id, () =>
          storage.saveLocked(
            row,
            revision,
            (async function* () {
              yield Buffer.from(text);
            })(),
          ),
        );
      const load = async (owner = 'local') => {
        let text = '';
        for await (const chunk of storage.read(owner, (await storage.get('local', 'plain'))!))
          text += Buffer.from(chunk);
        return text;
      };
      const file = (text: string) => {
        const name = `sha256-${createHash('sha256').update(text).digest('hex')}`;
        return files(root).find((path) => path.endsWith(name));
      };
      // The same database outside the supervised process gets no local storage.
      expect(await storage.available()).toBe(false);
      await expect(save(0, 'refused')).rejects.toThrow('external byte store');
      state[managed] = join(root, 'app-data');
      expect(await storage.available()).toBe(true);
      await save(0, 'first');
      expect(await load()).toBe('first');
      await expect(load('other')).rejects.toThrow('metadata');
      expect(
        (await pool.query('SELECT 1 FROM asset_prefixed_bytes UNION ALL SELECT 1 FROM asset_blobs'))
          .rowCount,
      ).toBe(0);

      vi.stubEnv('OPENMAIC_SANDBOX_CHECKPOINT_OWNER_BYTES', '1024');
      await expect(save(1, 'x'.repeat(2048))).rejects.toThrow('quota');
      vi.unstubAllEnvs();
      expect(await load()).toBe('first');
      await expect(save(0, 'stale')).rejects.toThrow('newer');
      await save(1, 'second');
      expect(await load()).toBe('second');
      expect(file('first')).toBeDefined();
      await pool.query(
        "UPDATE sandbox_checkpoint_objects SET updated_at=now()-interval '25 hours'",
      );
      expect((await storage.collect()).deferred).toBe(0);
      expect(file('first')).toBeUndefined();

      const path = join(root, 'checkpoints', file('second')!);
      fs.writeFileSync(path, 'edited');
      await expect(load()).rejects.toThrow('checksum');
      fs.writeFileSync(path, 'second');

      // A named backend is used as is. Its failure never falls back to this disk.
      for (const name of ['OPENMAIC_SANDBOX_CHECKPOINT_S3_BUCKET', 'ASSET_S3_BUCKET']) {
        vi.stubEnv(name, 'INVALID');
        expect(await storage.available()).toBe(false);
        await expect(save(2, 'third')).rejects.toThrow('S3');
        expect(await load()).toBe('second');
        vi.unstubAllEnvs();
      }
      expect(file('third')).toBeUndefined();
    } finally {
      await pool.end();
      await server.stop();
    }
  });
});
