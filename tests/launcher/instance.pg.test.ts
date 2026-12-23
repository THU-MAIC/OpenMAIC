import { fork, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { backup, openInstance } from '@/launcher/postgres/instance';
import { instanceKey, openSecret, sealSecret } from '@/lib/server/secret-box';
import { listReadableCourses } from '@/lib/server/courses/access';
import { listMaterialFolders } from '@/lib/persistence/material-library';

const bin = process.env.OPENMAIC_TEST_PG_BIN!;
if (!bin && process.env.STORAGE_PG_CONTRACT_REQUIRED === '1')
  throw new Error('Missing OPENMAIC_TEST_PG_BIN');
type Server = Awaited<ReturnType<typeof openInstance>>;
async function query(server: Server, action: (c: Client) => Promise<void>) {
  const client = new Client({ connectionString: server.databaseUrl });
  await client.connect();
  try {
    await action(client);
  } finally {
    await client.end();
  }
}

function snapshot(root: string) {
  const hash = createHash('sha256');
  for (const path of fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    const file = join(root, path);
    const stat = fs.lstatSync(file);
    hash.update(JSON.stringify([path, stat.mode, stat.mtimeMs, stat.ino]));
    if (stat.isFile()) hash.update(fs.readFileSync(file));
    if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
  }
  return hash.digest('hex');
}

describe.skipIf(!bin)('managed PostgreSQL 16', { timeout: 30000 }, () => {
  let base: string;
  let home: string;
  let root: string;
  const options = () => ({ home, bin, owner: 'test' });
  const path = (file: string) => join(root, file);
  const fresh = () => fs.mkdtempSync(join(base, 'with spaces '));

  beforeAll(async () => {
    base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'instance-')));
    home = fresh();
    const server = await openInstance(options(), 'create');
    root = server.directory;
    await server.stop();
  }, 30000);

  afterAll(() => {
    if (!base) return;
    const pidFiles = fs
      .readdirSync(base, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('postmaster.pid'));
    if (pidFiles.length) throw new Error(`Check PostgreSQL before removing ${base}`);
    fs.rmSync(base, { recursive: true });
  });

  it('uses only a private socket, a restricted login and a stable UTF-8 character locale', async () => {
    vi.stubEnv('PGHOST', 'invalid.example');
    vi.stubEnv('PGPORT', '1');
    const manifest = JSON.parse(fs.readFileSync(path('instance.json'), 'utf8'));
    const server = await openInstance(options());
    try {
      expect(new URL(server.databaseUrl).searchParams.get('host')).toBe(
        fs.readFileSync(join(home, 'socket'), 'utf8'),
      );
      await query(server, async (client) => {
        const {
          rows: [row],
        } = await client.query(`SELECT current_setting('listen_addresses') AS listen,
          inet_server_addr() AS ip, current_setting('data_checksums') AS checksums,
          current_user AS role, current_setting('is_superuser') AS privileged,datctype,datcollate
          FROM pg_database WHERE datname=current_database()`);
        expect(row).toEqual({
          listen: '',
          ip: null,
          checksums: 'on',
          role: 'openmaic',
          privileged: 'off',
          datctype: manifest.ctype,
          datcollate: 'C',
        });
        expect(manifest.ctype).toMatch(/utf-?8/i);
        await expect(server.stop()).rejects.toThrow('Close other');
        expect(() => backup(options(), join(base, 'busy'))).toThrow(/locked/);
      });
    } finally {
      vi.unstubAllEnvs();
      await Promise.all([server.stop(), server.stop()]);
    }
    expect(fs.existsSync(path('pg/postmaster.pid'))).toBe(false);
  });

  it('matches accented Latin, Cyrillic and CJK folder names and pages tied courses in C order', async () => {
    const server = await openInstance(options());
    try {
      await query(server, async (db) => {
        await db.query(`
          CREATE TEMP TABLE material_folders AS SELECT name AS id,name,'test' AS owner_id,
            name AS normalized_name,0 AS created_at,0 AS updated_at FROM unnest(ARRAY['École','Москва','中文']) name;
          CREATE TEMP TABLE owner_material(owner_id text,folder_id text,derived_from text,deleted_at int,status text);
          CREATE TEMP TABLE document_stages AS SELECT id,id AS name,NULL::text AS description,
            false AS interactive_mode,false AS task_engine_mode,1 AS created_at,2 AS updated_at,
            NULL::text AS folder_id FROM unnest(ARRAY['a','Z','A']) id;
          CREATE TEMP TABLE stage_meta AS SELECT id AS stage_id,'test' AS owner_id,NULL::int AS deleted_at FROM document_stages;
          CREATE TEMP TABLE document_stage_revision(stage_id text,rev int);
          CREATE TEMP TABLE document_scenes(stage_id text)`);
        for (const [query, name] of [
          ['é', 'École'],
          ['моск', 'Москва'],
          ['中', '中文'],
        ]) {
          expect(await listMaterialFolders(db, 'test', { query })).toMatchObject([{ name }]);
        }
        const user = {
          ownerId: 'test',
          kind: 'user',
          roles: new Set<string>(),
          assurance: 'verified',
        } as const;
        const first = await listReadableCourses(db, user, { limit: 2 });
        expect(first.map((c) => c.id)).toEqual(['A', 'Z']);
        expect(await listReadableCourses(db, user, { limit: 2, after: first[1] })).toMatchObject([
          { id: 'a' },
        ]);
      });
    } finally {
      await server.stop();
    }
  });

  function contender() {
    const child = fork('tests/launcher/contender.ts', [home, bin], {
      execArgv: ['--import', 'tsx'],
    });
    const outcome = new Promise<string>((resolve, reject) => {
      child.once('message', (value) => resolve(String(value)));
      child.once('exit', () => reject(new Error('Contender exited without a result')));
    });
    return { child, outcome };
  }

  it('admits one of five processes and retires its verified orphan on a new socket', async () => {
    const children = Array.from({ length: 5 }, contender);
    try {
      const results = await Promise.all(children.map((c) => c.outcome));
      expect(results.filter((r) => r === 'opened')).toHaveLength(1);
      expect(results.filter((r) => r.includes('locked'))).toHaveLength(4);
      const winner = children[results.indexOf('opened')].child;
      const previous = fs.readFileSync(join(home, 'socket'), 'utf8');
      const exit = once(winner, 'exit');
      winner.kill('SIGKILL');
      await exit;
      expect(() => backup(options(), join(base, 'running'))).toThrow(/Stop PostgreSQL/);
      const server = await openInstance(options());
      try {
        expect(new URL(server.databaseUrl).searchParams.get('host')).not.toBe(previous);
      } finally {
        await server.stop();
      }
    } finally {
      for (const { child } of children) if (child.connected) child.disconnect();
    }
  });

  it('recovers committed WAL after both the manager and the postmaster are killed', async () => {
    const server = await openInstance(options());
    try {
      await query(server, async (client) => {
        await client.query("CREATE TABLE note AS SELECT 'before' AS data");
      });
    } finally {
      await server.stop();
    }
    const { child, outcome } = contender();
    expect(await outcome).toBe('opened');
    const pid = Number(fs.readFileSync(path('pg/postmaster.pid'), 'utf8').split('\n')[0]);
    const client = new Client({
      database: 'openmaic',
      user: 'openmaic',
      port: 5467,
      host: fs.readFileSync(join(home, 'socket'), 'utf8'),
      password: fs.readFileSync(path('keys/app'), 'utf8'),
    });
    await client.connect();
    await client.query("INSERT INTO note VALUES ('committed')");
    await client.end();
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
    const reopened = await openInstance(options());
    try {
      await query(reopened, async (db) => {
        expect((await db.query('SELECT data FROM note ORDER BY data')).rows).toEqual([
          { data: 'before' },
          { data: 'committed' },
        ]);
      });
    } finally {
      await reopened.stop();
    }
  });

  it('restores a stopped copy to another home with its attachments, checkpoints and key', async () => {
    const original = await openInstance(options());
    try {
      await query(original, async (db) => {
        await db.query("CREATE TABLE saved AS SELECT 'saved' AS value");
      });
    } finally {
      await original.stop();
    }
    const key = instanceKey({}, path('keys'));
    const sealed = sealSecret('saved value', 'context', key);
    fs.writeFileSync(path('app-data/file'), 'attachment', { mode: 0o600 });
    fs.writeFileSync(path('checkpoints/file'), 'project', { mode: 0o600 });
    const dest = join(base, 'backup');
    const before = snapshot(root);
    backup(options(), dest);
    expect(snapshot(root)).toEqual(before);
    const saved = snapshot(dest);
    expect(() => backup(options(), dest)).toThrow(/new backup/);
    await expect(openInstance(options(), { restoreFrom: dest })).rejects.toThrow(
      /empty managed home/,
    );
    const restored = await openInstance({ ...options(), home: fresh() }, { restoreFrom: dest });
    try {
      expect(fs.readFileSync(join(restored.directory, 'app-data/file'), 'utf8')).toBe('attachment');
      expect(fs.readFileSync(join(restored.directory, 'checkpoints/file'), 'utf8')).toBe('project');
      expect(openSecret(sealed, 'context', instanceKey({}, join(restored.directory, 'keys')))).toBe(
        'saved value',
      );
      await query(restored, async (db) => {
        expect((await db.query('SELECT value FROM saved')).rows).toEqual([{ value: 'saved' }]);
      });
    } finally {
      await restored.stop();
    }
    expect(snapshot(dest)).toEqual(saved);
  });

  async function refused(reason: RegExp) {
    const before = snapshot(home);
    await expect(openInstance(options())).rejects.toThrow(reason);
    expect(snapshot(home)).toBe(before);
  }

  it.each([
    ['pg/PG_VERSION', '17\n', /PG_VERSION/],
    ['instance.json', '{}', /manifest/],
    ['keys/admin', 'damaged', /manifest/],
    ['pg/pg_hba.conf', 'local all all trust', /manifest/],
    ['pg/global/pg_control', 'corrupt', /control file/],
    ['keys/instance-secret.key', null, /instance-secret/],
  ] as const)(
    'leaves the original tree unchanged when %s is damaged or missing',
    async (file, value, reason) => {
      const original = fs.readFileSync(path(file));
      if (value === null) fs.unlinkSync(path(file));
      else fs.writeFileSync(path(file), value);
      try {
        await refused(reason);
      } finally {
        fs.writeFileSync(path(file), original, { mode: 0o600 });
      }
    },
  );

  it('rejects loose permissions, redirection, interrupted staging and a full filesystem before starting', async () => {
    fs.chmodSync(path('pg'), 0o755);
    try {
      await refused(/permissions/);
    } finally {
      fs.chmodSync(path('pg'), 0o700);
    }
    fs.symlinkSync(path('keys/app'), path('app-data/link'));
    try {
      await refused(/link/);
    } finally {
      fs.unlinkSync(path('app-data/link'));
    }
    const stage = join(home, 'initializing');
    fs.mkdirSync(stage);
    try {
      await refused(/Interrupted/);
    } finally {
      fs.rmdirSync(stage);
    }
    const full = { ...fs.statfsSync(home), bavail: 0 };
    const stat = vi.spyOn(fs, 'statfsSync').mockReturnValue(full);
    try {
      await refused(/disk space/);
    } finally {
      stat.mockRestore();
    }
  });

  it('preserves the source on ENOSPC and rejects a partial backup', async () => {
    const before = snapshot(home);
    const dest = join(base, 'partial');
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    try {
      expect(() => backup(options(), dest)).toThrow(/ENOSPC/);
    } finally {
      copy.mockRestore();
    }
    expect(snapshot(home)).toBe(before);
    expect(fs.existsSync(join(dest, 'instance.json'))).toBe(false);
    await expect(
      openInstance({ ...options(), home: fresh() }, { restoreFrom: dest }),
    ).rejects.toThrow();
  });

  it('never stores the explicit instance secret or adopts a different owner', async () => {
    const target = { ...options(), home: fresh(), externalSecret: 'explicit secret' };
    const server = await openInstance(target, 'create');
    try {
      expect(server.instanceSecret).toBe(target.externalSecret);
      expect(fs.existsSync(join(server.directory, 'keys/instance-secret.key'))).toBe(false);
      expect(fs.readFileSync(join(server.directory, 'instance.json'), 'utf8')).not.toContain(
        target.externalSecret,
      );
    } finally {
      await server.stop();
    }
    const before = snapshot(target.home);
    await expect(openInstance({ ...target, externalSecret: 'wrong' })).rejects.toThrow(/mismatch/);
    await expect(openInstance({ ...target, owner: 'other' })).rejects.toThrow(/mismatch/);
    expect(snapshot(target.home)).toBe(before);
  });

  it('does not change a recorded locale that is unavailable', async () => {
    const file = path('instance.json');
    const sum = path('instance.sha256');
    const original = fs.readFileSync(file, 'utf8');
    const save = (data: string) => {
      fs.writeFileSync(file, data);
      fs.writeFileSync(sum, createHash('sha256').update(data).digest('hex'));
    };
    save(JSON.stringify({ ...JSON.parse(original), ctype: 'missing' }));
    try {
      await refused(/Missing UTF-8 locale/);
    } finally {
      save(original);
    }
  });

  it('refuses a reused PID without signalling the unrelated process', async () => {
    const other = spawn('/bin/sleep', ['60']);
    const socket = join(home, 'socket');
    const pidFile = path('pg/postmaster.pid');
    fs.writeFileSync(socket, '/tmp/invalid', { mode: 0o600 });
    fs.writeFileSync(pidFile, `${other.pid}\n${path('pg')}\n`, { mode: 0o600 });
    try {
      fs.writeFileSync(socket, join(fs.realpathSync('/tmp'), 'oma-pg-abcdef'));
      await refused(/Unknown process/);
      expect(other.signalCode).toBeNull();
      expect(other.exitCode).toBeNull();
    } finally {
      other.kill();
      fs.unlinkSync(pidFile);
      fs.unlinkSync(socket);
    }
  });
});
