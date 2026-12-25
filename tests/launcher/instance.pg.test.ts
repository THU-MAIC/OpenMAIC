import { execFileSync, execSync, fork, spawn } from 'node:child_process';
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
import { address, onWindows, remove } from './system';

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
    remove(base);
  });

  it('uses only a private address, a restricted login and a stable UTF-8 character locale', async () => {
    vi.stubEnv('PGHOST', 'invalid.example');
    vi.stubEnv('PGPORT', '1');
    const manifest = JSON.parse(fs.readFileSync(path('instance.json'), 'utf8'));
    const server = await openInstance(options());
    try {
      const url = new URL(server.databaseUrl);
      expect(url.hostname).toBe(onWindows ? '127.0.0.1' : 'localhost');
      expect(url.port).toBe(String(address(home).port));
      expect(url.searchParams.get('host')).toBe(onWindows ? null : address(home).host);
      if (onWindows) {
        for (const [user, password] of [
          ['openmaic', 'wrong'],
          ['oma_admin', 'wrong'],
          // The right password, but this login may not open that database.
          ['oma_admin', fs.readFileSync(path('keys/admin'), 'utf8')],
        ]) {
          const intruder = new URL(url);
          Object.assign(intruder, { username: user, password });
          const client = new Client({ connectionString: intruder.href });
          await expect(client.connect()).rejects.toThrow(/authentication|rejects/);
        }
      }
      await query(server, async (client) => {
        const {
          rows: [row],
        } = await client.query(`SELECT current_setting('listen_addresses') AS listen,
          inet_server_addr() AS ip, current_setting('data_checksums') AS checksums,
          current_user AS role, current_setting('is_superuser') AS privileged,datctype,datcollate
          FROM pg_database WHERE datname=current_database()`);
        expect(row).toEqual({
          listen: onWindows ? '127.0.0.1' : '',
          ip: onWindows ? '127.0.0.1' : null,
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

  it('admits one of five processes and retires its verified orphan on a new address', async () => {
    const children = Array.from({ length: 5 }, contender);
    try {
      const results = await Promise.all(children.map((c) => c.outcome));
      expect(results.filter((r) => r === 'opened')).toHaveLength(1);
      expect(results.filter((r) => r.includes('locked'))).toHaveLength(4);
      const winner = children[results.indexOf('opened')].child;
      const previous = address(home);
      const exit = once(winner, 'exit');
      winner.kill('SIGKILL');
      await exit;
      expect(() => backup(options(), join(base, 'running'))).toThrow(/Stop PostgreSQL/);
      const server = await openInstance(options());
      try {
        expect(address(home)).not.toEqual(previous);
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
      ...address(home),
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

  // The launcher and the postmaster end at once, without any shutdown.
  async function killed(meanwhile: (client: Client) => Promise<void> = async () => {}) {
    const { child, outcome } = contender();
    expect(await outcome).toBe('opened');
    const password = fs.readFileSync(path('keys/app'), 'utf8');
    const client = new Client({
      ...address(home),
      ...{ database: 'openmaic', user: 'openmaic', password },
    });
    client.on('error', () => {});
    await client.connect();
    await meanwhile(client);
    const [pid] = fs.readFileSync(path('pg/postmaster.pid'), 'utf8').split('\n');
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    process.kill(Number(pid), 'SIGKILL');
    await exit;
    await vi.waitFor(() => expect(() => process.kill(Number(pid), 0)).toThrow(), { timeout: 5000 });
    return client;
  }
  async function answers() {
    const server = await openInstance(options());
    try {
      await query(server, async (db) => {
        expect((await db.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
      });
    } finally {
      await server.stop();
    }
  }

  if (onWindows)
    it('does not take the PID file of a killed server for the new one', async () => {
      const client = await killed();
      // pg_ctl accepts any PID file that is younger than its own start.
      const file = path('pg/postmaster.pid');
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      expect(lines[7]).toContain('ready');
      lines[2] = String(Math.floor(Date.now() / 1000) + 60);
      fs.writeFileSync(file, lines.join('\n'));
      await answers();
      await client.end().catch(() => {});
    }, 120000);

  if (onWindows)
    it('waits for a process of a killed server that still holds its memory', async () => {
      const seconds = 35; // pg_ctl itself waits for 30.
      const client = await killed(async (db) => {
        // Never waits, so it does not notice that its server is gone.
        const busy = db.query(`DO $$
          DECLARE until timestamptz := clock_timestamp() + interval '${seconds} s';
          BEGIN WHILE clock_timestamp() < until LOOP END LOOP; END $$`);
        busy.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1000));
      });
      const notice = vi.spyOn(console, 'error').mockImplementation(() => {});
      await answers();
      const messages = notice.mock.calls.flat();
      notice.mockRestore();
      expect(messages).toEqual([expect.stringContaining('previous')]);
      await client.end().catch(() => {});
    }, 180000);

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
    if (onWindows) {
      // Everyone, by number: the name depends on the display language.
      for (const target of [home, path('checkpoints'), path('keys/app')]) {
        execFileSync('icacls', [target, '/grant', '*S-1-1-0:R'], { stdio: 'ignore' });
        const { message } = await openInstance(options()).then(
          () => new Error('Accepted'),
          (error: Error) => error,
        );
        expect(message).toContain(`can open ${target}.`);
        const commands = message.match(/^icacls .*$/gm)!;
        expect(commands).toHaveLength(2);
        for (const command of commands) execSync(command, { stdio: 'ignore' });
        await answers();
      }
    } else {
      fs.chmodSync(path('pg'), 0o755);
      try {
        await refused(/permissions/);
      } finally {
        fs.chmodSync(path('pg'), 0o700);
      }
    }
    // A junction, where the system tells one from a symbolic link.
    fs.symlinkSync(path('keys'), path('app-data/link'), 'junction');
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

  if (onWindows)
    it('starts beside an unrelated process that reuses the PID', async () => {
      const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
      const pidFile = path('pg/postmaster.pid');
      fs.writeFileSync(pidFile, `${other.pid}\n${path('pg')}\n`);
      try {
        await answers();
        expect(fs.existsSync(pidFile)).toBe(false);
        expect(other.signalCode).toBeNull();
        expect(other.exitCode).toBeNull();
      } finally {
        other.kill();
        fs.rmSync(pidFile, { force: true });
      }
    });

  if (!onWindows)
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
