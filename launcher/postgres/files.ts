import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectInstanceSecret } from '../../lib/server/secret-box';

export interface Options {
  home: string;
  bin: string;
  owner: string;
  externalSecret?: string;
}

/** What a home holds before its first cluster is complete. */
export const UNUSED_HOME = ['manager.lock', 'server.log'];

export const cleanEnv: NodeJS.ProcessEnv = {
  NODE_ENV: process.env.NODE_ENV,
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
};
export const exists = (path: string) => !!fs.lstatSync(path, { throwIfNoEntry: false });
export const read = (path: string) => fs.readFileSync(path, 'utf8');
export const write = (path: string, data: string) =>
  fs.writeFileSync(path, data, { mode: 0o600, flag: 'wx', flush: true });

export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

export function privatePath(path: string, directory = false) {
  const s = fs.lstatSync(path);
  check(
    s.uid === process.getuid?.() &&
      (directory ? s.isDirectory() : s.isFile() && s.nlink === 1) &&
      (s.mode & 0o7777) === (directory ? 0o700 : 0o600) &&
      fs.realpathSync(path) === path,
    `Unsafe owner, permissions or link at ${path}. Check ownership and restore private modes (0700/0600).`,
  );
}

export function checkTree(root: string) {
  privatePath(root, true);
  let size = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name);
    if (entry.isDirectory()) size += checkTree(file);
    else {
      privatePath(file);
      size += fs.statSync(file).size;
    }
  }
  return size;
}

export function space(dir: string, extra = 0) {
  const { bavail, bsize } = fs.statfsSync(dir);
  check(
    bavail * bsize >= extra + 64 * 1024 * 1024,
    `Not enough disk space at ${dir}. Free some and try again.`,
  );
}

function digest(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function locale(saved?: string) {
  const names = ['en_US.UTF-8', 'en_US.utf8', 'C.UTF-8', 'C.utf8'];
  for (const name of names) {
    if (saved !== undefined && name !== saved) continue;
    try {
      const charmap = execFileSync('/usr/bin/locale', ['charmap'], {
        env: { ...cleanEnv, LC_ALL: name },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (charmap.trim() === 'UTF-8') return name;
    } catch {
      /* Try another spelling only on first initialization. */
    }
  }
  throw new Error(
    `Missing UTF-8 locale. Check locale -a and install ${saved ?? 'en_US.UTF-8 or C.UTF-8'}.`,
  );
}

export function provision(root: string, options: Options) {
  for (const dir of ['keys', 'app-data', 'checkpoints'])
    fs.mkdirSync(join(root, dir), { mode: 0o700 });
  for (const key of ['admin', 'app'])
    write(join(root, 'keys', key), randomBytes(32).toString('hex'));
  if (!options.externalSecret)
    write(join(root, 'keys', 'instance-secret.key'), randomBytes(32).toString('base64'));
}

// PostgreSQL 16 ControlFileData on our little-endian arm64 and x64 targets.
// Check before starting postgres (WAL replay itself can modify the cluster).
export function control(root: string) {
  const data = join(root, 'pg');
  check(
    read(join(data, 'PG_VERSION')).trim() === '16',
    'Wrong PG_VERSION. Use the original PostgreSQL major version.',
  );
  const bytes = fs.readFileSync(join(data, 'global/pg_control'));
  check(
    bytes.length === 8192 && bytes.readUInt32LE(8) === 1300,
    'Invalid PostgreSQL 16 control file.',
  );
  return { systemId: bytes.readBigUInt64LE().toString(), offline: bytes.readUInt32LE(16) === 1 };
}

export function credentials(root: string, options: Options, ctype: string) {
  const keys = join(root, 'keys');
  const admin = read(join(keys, 'admin'));
  const app = read(join(keys, 'app'));
  const secret = options.externalSecret?.trim() || read(join(keys, 'instance-secret.key'));
  const { kid } = inspectInstanceSecret({ OPENMAIC_SECRET_KEY: secret }, keys);
  const configs = ['postgresql.conf', 'postgresql.auto.conf', 'pg_hba.conf', 'pg_ident.conf'];
  const manifest = {
    format: 1,
    platform: process.platform,
    cpu: process.arch,
    major: 16,
    systemId: control(root).systemId,
    owner: options.owner,
    ctype,
    kid,
    external: !!options.externalSecret,
    checkpoints: 'local',
    passwords: [digest(admin), digest(app)],
    config: configs.map((name) => digest(fs.readFileSync(join(root, 'pg', name)))),
  };
  return { root, admin, app, secret, manifest };
}
export type Cluster = ReturnType<typeof credentials>;

export function save(cluster: Cluster) {
  const json = JSON.stringify(cluster.manifest);
  write(join(cluster.root, 'instance.json'), json);
  write(join(cluster.root, 'instance.sha256'), digest(json));
}

export function inspect(root: string, options: Options) {
  for (const dir of [root, ...['keys', 'pg', 'app-data', 'checkpoints'].map((d) => join(root, d))])
    privatePath(dir, true);
  checkTree(join(root, 'keys'));
  for (const file of [
    'instance.json',
    'instance.sha256',
    'pg/PG_VERSION',
    'pg/global/pg_control',
    'pg/postgresql.conf',
    'pg/postgresql.auto.conf',
    'pg/pg_hba.conf',
    'pg/pg_ident.conf',
  ])
    privatePath(join(root, file));
  const json = read(join(root, 'instance.json'));
  check(digest(json) === read(join(root, 'instance.sha256')), 'Changed instance manifest.');
  const cluster = credentials(root, options, locale(JSON.parse(json).ctype));
  check(
    JSON.stringify(cluster.manifest) === json,
    'Instance manifest mismatch. Check owner, keys, locale, configuration and cluster identity.',
  );
  return cluster;
}

export function acquire(options: Options) {
  const { home, owner } = options;
  check(
    process.getuid?.() && owner.trim() && options.externalSecret?.trim() !== '',
    'Use a non-root account and non-empty owner and key.',
  );
  privatePath(home, true);
  space(home);
  const path = join(home, 'manager.lock');
  if (!exists(path)) {
    try {
      write(path, '');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  privatePath(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=200; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    check(
      !exists(join(home, 'initializing')),
      exists(join(home, 'instance'))
        ? 'Interrupted initialization. Inspect the staging directory before restoring into a new home.'
        : `Interrupted initialization: the first start did not finish. Delete ${home} and try again.`,
    );
    return () => db.close();
  } catch (e) {
    db.close();
    throw e;
  }
}

export function failure(options: Options, e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  if (/ENOSPC|No space left on device/.test(message))
    return new Error(`Disk full (ENOSPC) at ${options.home}. Free some space and try again.`);
  return new Error(message.includes(options.home) ? message : `${message} (${options.home})`);
}
