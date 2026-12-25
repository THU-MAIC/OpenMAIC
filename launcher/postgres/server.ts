import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { check, control, exists, privatePath, read, type Cluster, type Options } from './files';
import { loopback } from './loopback';
import { platform } from './platform';
import { socket } from './socket';
import type { Running } from './transport';

const { env, program } = platform;
export const transport = process.platform === 'win32' ? loopback : socket;
const run = promisify(execFile);

export function version(bin: string) {
  const output = execFileSync(join(bin, program('postgres')), ['-V'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  check(/^postgres \(PostgreSQL\) 16\./.test(output), 'Select a PostgreSQL 16 bin directory.');
}

export async function init(bin: string, root: string, ctype: string) {
  const dir = join(root, 'pg');
  const created = run(
    join(bin, program('initdb')),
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
      ...transport.auth,
      '--pwfile=' + join(root, 'keys/admin'),
    ],
    { env, windowsHide: true },
  );
  await created.catch(({ message, stderr = '' }: Error & { stderr?: string }) => {
    // Its own last word, not the command line and the progress before it.
    const reason = stderr
      .trim()
      .split('\n')
      .findLast((line) => /error|fatal/i.test(line));
    throw new Error('Cannot create the database. ' + (reason ?? message.split('\n')[0]));
  });
  fs.writeFileSync(join(dir, 'pg_hba.conf'), [...transport.rules, ''].join('\n'), { flush: true });
}

// Act only on a server that is provably the one of this cluster.
async function admin<T>(server: Running, action: (client: Client) => Promise<T>) {
  transport.verify(server);
  const { host, port, cluster } = server;
  const client = new Client({
    host,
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
    } = await client.query(
      `
      SELECT pg_backend_pid() AS backend, system_identifier::text AS id,
        current_setting('data_directory') AS data,
        current_setting('server_version_num')::int / 10000 AS major,
        ${transport.isLocal} AS local,
        current_setting('data_checksums') = 'on' AS checksums
      FROM pg_control_system()`,
      [host],
    );
    check(
      transport.owns(server, row.backend) &&
        resolve(row.data) === join(cluster.root, 'pg') &&
        row.id === cluster.manifest.systemId &&
        row.major === 16 &&
        row.local &&
        row.checksums,
      'Cannot verify PostgreSQL identity.',
    );
    return await action(client);
  } finally {
    await client.end();
  }
}

export async function stop(options: Options, server: Running) {
  const { cluster } = server;
  transport.confirm(options, server);
  await admin(server, async (client) => {
    const other = await client.query(
      "SELECT 1 FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
    );
    check(!other.rowCount, 'Close other database clients before stopping.');
  });
  transport.verify(server);
  const data = join(cluster.root, 'pg');
  await run(
    join(options.bin, program('pg_ctl')),
    ['-D', data, '-m', 'fast', '-w', '-t', '30', 'stop'],
    { env, windowsHide: true },
  );
  check(
    !exists(join(data, 'postmaster.pid')) && control(cluster.root).offline,
    'Shutdown incomplete.',
  );
  transport.release(options, server);
}

/** Remove what a failed first start made, unless a server may still be using it. */
export function discard(options: Options, stage: string) {
  if (exists(join(stage, 'pg/postmaster.pid'))) return;
  transport.discard(options);
  fs.rmSync(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export async function retire(options: Options, cluster: Cluster) {
  const path = join(cluster.root, 'pg/postmaster.pid');
  if (!exists(path)) return;
  privatePath(path);
  const [first, data] = read(path).split(/\r?\n/);
  const pid = Number(first);
  check(
    Number.isSafeInteger(pid) && pid > 1 && resolve(data ?? '') === join(cluster.root, 'pg'),
    'Unknown PostgreSQL PID or directory.',
  );
  const server = await transport.previous(options, cluster, pid);
  if (server) await stop(options, server);
}

export async function start(options: Options, cluster: Cluster, create = false) {
  const server = await transport.launch(options, cluster);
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
