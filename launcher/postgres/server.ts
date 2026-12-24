import { execFile, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from 'pg';
import {
  check,
  cleanEnv,
  control,
  exists,
  privatePath,
  read,
  write,
  type Cluster,
  type Options,
} from './files';

const port = 5467;
// Looked up on use: Windows, which has no /tmp, loads this file before it reads the settings.
const socketRoot = () => join(fs.realpathSync('/tmp'), 'oma-pg-');
const run = promisify(execFile);

export function version(bin: string) {
  const output = execFileSync(join(bin, 'postgres'), ['-V'], { env: cleanEnv, encoding: 'utf8' });
  check(/^postgres \(PostgreSQL\) 16\./.test(output), 'Select a PostgreSQL 16 bin directory.');
}

export async function init(bin: string, root: string, ctype: string) {
  const dir = join(root, 'pg');
  const created = run(
    join(bin, 'initdb'),
    [
      '-D',
      dir,
      '-U',
      'oma_admin',
      '-E',
      'UTF8',
      '--locale=C',
      '--lc-ctype=' + ctype,
      '--data-checksums',
      '--auth-local=scram-sha-256',
      '--auth-host=reject',
      '--pwfile=' + join(root, 'keys/admin'),
    ],
    { env: cleanEnv },
  );
  await created.catch(({ message, stderr = '' }: Error & { stderr?: string }) => {
    // Its own last word, not the command line and the progress before it.
    const reason = stderr
      .trim()
      .split('\n')
      .findLast((line) => /error|fatal/i.test(line));
    throw new Error('Cannot create the database. ' + (reason ?? message.split('\n')[0]));
  });
  fs.writeFileSync(
    join(dir, 'pg_hba.conf'),
    [
      'local postgres oma_admin scram-sha-256',
      'local openmaic openmaic scram-sha-256',
      'local all all reject',
      'host all all all reject',
      '',
    ].join('\n'),
    { flush: true },
  );
}

export function connection(socket: string, password: string) {
  return `postgresql://openmaic:${password}@localhost:${port}/openmaic?host=${encodeURIComponent(socket)}&sslmode=disable`;
}

function live(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw e;
  }
}

type Running = { cluster: Cluster; socket: string; pid: number };

function record(home: string) {
  const path = join(home, 'socket');
  privatePath(path);
  const socket = read(path);
  const root = socketRoot();
  check(
    socket.startsWith(root) && /^[a-zA-Z0-9]{6}$/.test(socket.slice(root.length)),
    'Unknown socket path.',
  );
  return socket;
}

function verifyPid(server: Running) {
  const { cluster, socket, pid } = server;
  const data = join(cluster.root, 'pg');
  const path = join(data, 'postmaster.pid');
  privatePath(path);
  const lines = read(path).split('\n');
  check(
    lines[0] === String(pid) &&
      lines[1] === data &&
      lines[3] === String(port) &&
      lines[4] === socket &&
      lines[5] === '' &&
      lines[7]?.trim() === 'ready',
    'Unrecognized PostgreSQL PID file.',
  );
  privatePath(socket, true);
  const address = join(socket, '.s.PGSQL.' + port);
  const s = fs.lstatSync(address);
  check(
    s.isSocket() &&
      s.uid === process.getuid?.() &&
      (s.mode & 0o777) === 0o700 &&
      read(address + '.lock')
        .split('\n', 5)
        .join('\n') === lines.slice(0, 5).join('\n'),
    'Wrong PostgreSQL socket identity.',
  );
}

// Prove that the PID is the actual parent of our authenticated backend.
// A stale PID, even one pointing to another postgres, is not a stop authority.
async function admin<T>(server: Running, action: (client: Client) => Promise<T>) {
  verifyPid(server);
  const { socket, pid, cluster } = server;
  const client = new Client({
    host: socket,
    port,
    user: 'oma_admin',
    password: cluster.admin,
    database: 'postgres',
    ssl: false,
    options: '-c search_path=pg_catalog',
    // Generous for a busy computer: a server that is not there refuses at once.
    connectionTimeoutMillis: 20_000,
    query_timeout: 20_000,
  });
  try {
    await client.connect();
    const {
      rows: [row],
    } = await client.query(`
      SELECT pg_backend_pid() AS backend, system_identifier::text AS id,
        current_setting('data_directory') AS data, current_setting('unix_socket_directories') AS socket,
        current_setting('server_version_num')::int / 10000 AS major,
        current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL AS local,
        current_setting('data_checksums') = 'on' AS checksums
      FROM pg_control_system()`);
    const parent = execFileSync(
      '/bin/ps',
      ['-p', String(row.backend), '-o', 'ppid=', '-o', 'uid='],
      { encoding: 'utf8', env: cleanEnv },
    )
      .trim()
      .split(/\s+/);
    check(
      parent[0] === String(pid) &&
        parent[1] === String(process.getuid?.()) &&
        row.data === join(cluster.root, 'pg') &&
        row.id === cluster.manifest.systemId &&
        row.major === 16 &&
        row.local &&
        row.socket === socket &&
        row.checksums,
      'Cannot verify PostgreSQL identity.',
    );
    return await action(client);
  } finally {
    await client.end();
  }
}

export async function stop(options: Options, server: Running) {
  const { cluster, socket } = server;
  check(record(options.home) === socket, 'Changed socket record.');
  await admin(server, async (client) => {
    const other = await client.query(
      "SELECT 1 FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
    );
    check(!other.rowCount, 'Close other database clients before stopping.');
  });
  verifyPid(server);
  const data = join(cluster.root, 'pg');
  await run(join(options.bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', '-t', '30', 'stop'], {
    env: cleanEnv,
  });
  check(
    !exists(join(data, 'postmaster.pid')) && control(cluster.root).offline,
    'Shutdown incomplete.',
  );
  fs.rmdirSync(socket);
  fs.unlinkSync(join(options.home, 'socket'));
}

/** Remove what a failed first start made, unless a server may still be using it. */
export function discard(options: Options, stage: string) {
  if (exists(join(stage, 'pg/postmaster.pid'))) return;
  const path = join(options.home, 'socket');
  if (exists(path)) {
    fs.rmSync(record(options.home), { recursive: true, force: true });
    fs.unlinkSync(path);
  }
  fs.rmSync(stage, { recursive: true, force: true });
}

export async function retire(options: Options, cluster: Cluster) {
  const path = join(cluster.root, 'pg/postmaster.pid');
  if (!exists(path)) return;
  privatePath(path);
  const [first, data] = read(path).split('\n');
  const pid = Number(first);
  check(
    Number.isSafeInteger(pid) && pid > 1 && data === join(cluster.root, 'pg'),
    'Unknown PostgreSQL PID or directory.',
  );
  const socket = record(options.home);
  if (live(pid)) {
    const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      env: cleanEnv,
      encoding: 'utf8',
    }).trim();
    check(
      cmd.startsWith(join(options.bin, 'postgres') + ' -D ' + data + ' '),
      'Unknown process. Stop the original server manually.',
    );
    await stop(options, { cluster, socket, pid });
  } else if (exists(socket)) {
    // Leave the data directory PID file to PostgreSQL's own crash recovery.
    privatePath(socket, true);
    const file = join(socket, '.s.PGSQL.' + port);
    if (exists(file + '.lock')) {
      privatePath(file + '.lock');
      check(read(file + '.lock').split('\n')[0] === first, 'Unknown stale socket.');
      if (exists(file) && fs.lstatSync(file).isSocket()) fs.unlinkSync(file);
      fs.unlinkSync(file + '.lock');
    }
    fs.rmdirSync(socket);
  }
}

export async function start(options: Options, cluster: Cluster, create = false) {
  const { home, bin } = options;
  const data = join(cluster.root, 'pg');
  const path = join(home, 'socket');
  const log = join(home, 'server.log');
  if (exists(log)) privatePath(log);
  const socket = fs.mkdtempSync(socketRoot());
  privatePath(socket, true);
  write(path + '.new', socket);
  fs.renameSync(path + '.new', path);
  const fd = fs.openSync(log, 'a', 0o600);
  const child = spawn(
    join(bin, 'postgres'),
    [
      '-D',
      data,
      '-h',
      '',
      '-k',
      socket,
      '-p',
      String(port),
      '-c',
      'unix_socket_permissions=0700',
      '-c',
      'log_min_error_statement=panic',
    ],
    {
      env: cleanEnv,
      detached: true,
      stdio: ['ignore', fd, fd],
    },
  );
  fs.closeSync(fd);
  child.unref();
  let error: Error | undefined;
  child.on('error', (e) => {
    error = e;
  });
  const pidFile = join(data, 'postmaster.pid');
  const deadline = Date.now() + 30000;
  while (true) {
    if (error) throw error;
    check(
      child.pid && child.exitCode === null && child.signalCode === null && Date.now() < deadline,
      `PostgreSQL startup failed. Inspect ${log}`,
    );
    if (exists(pidFile)) {
      const lines = read(pidFile).split('\n');
      if (lines[0] === String(child.pid) && lines[7]?.trim() === 'ready') break;
    }
    await delay(50);
  }
  const server = { cluster, pid: child.pid, socket };
  try {
    await admin(server, async (client) => {
      const {
        rows: [row],
      } = await client.query(`SELECT datctype, datcollate,
        'École' ILIKE 'é%' AND 'Москва' ILIKE 'моск%' AS matches FROM pg_database WHERE datname=current_database()`);
      check(
        row.datctype === cluster.manifest.ctype && row.datcollate === 'C' && row.matches,
        'Restore a working UTF-8 locale for case matching.',
      );
      if (create) {
        check(/^[a-f0-9]{64}$/.test(cluster.app), 'Invalid application key.');
        await client.query(`CREATE ROLE openmaic LOGIN NOSUPERUSER PASSWORD '${cluster.app}'`);
        await client.query('CREATE DATABASE openmaic OWNER openmaic');
      }
    });
    return server;
  } catch (e) {
    await stop(options, server);
    throw e;
  }
}
