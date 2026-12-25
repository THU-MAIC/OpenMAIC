// macOS and Linux: a Unix socket in a new private directory. The server has no TCP port.
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { check, exists, privatePath, read, write } from './files';
import { platform } from './platform';
import type { Transport } from './transport';

const port = 5467;
const root = () => join(fs.realpathSync('/tmp'), 'oma-pg-');

function record(home: string) {
  const path = join(home, 'socket');
  privatePath(path);
  const socket = read(path);
  check(
    socket.startsWith(root()) && /^[a-zA-Z0-9]{6}$/.test(socket.slice(root().length)),
    'Unknown socket path.',
  );
  return socket;
}

const ps = (pid: number, ...columns: string[]) =>
  execFileSync('/bin/ps', ['-p', String(pid), ...columns.flatMap((c) => ['-o', c + '='])], {
    env: platform.env,
    encoding: 'utf8',
  }).trim();

export const socket: Transport = {
  auth: ['--auth-local=scram-sha-256', '--auth-host=reject'],
  rules: [
    'local postgres oma_admin scram-sha-256',
    'local openmaic openmaic scram-sha-256',
    'local all all reject',
    'host all all all reject',
  ],
  url: ({ host }, password) =>
    `postgresql://openmaic:${password}@localhost:${port}/openmaic?host=${encodeURIComponent(host)}&sslmode=disable`,
  isLocal: `current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL
    AND current_setting('unix_socket_directories') = $1`,

  async launch({ home, bin }, cluster) {
    const data = join(cluster.root, 'pg');
    const path = join(home, 'socket');
    const log = join(home, 'server.log');
    if (exists(log)) privatePath(log);
    const host = fs.mkdtempSync(root());
    privatePath(host, true);
    write(path + '.new', host);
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
        host,
        '-p',
        String(port),
        '-c',
        'unix_socket_permissions=0700',
        '-c',
        'log_min_error_statement=panic',
      ],
      {
        env: platform.env,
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
    return { cluster, pid: child.pid, host, port };
  },

  verify({ cluster, host, pid }) {
    const data = join(cluster.root, 'pg');
    const path = join(data, 'postmaster.pid');
    privatePath(path);
    const lines = read(path).split('\n');
    check(
      lines[0] === String(pid) &&
        lines[1] === data &&
        lines[3] === String(port) &&
        lines[4] === host &&
        lines[5] === '' &&
        lines[7]?.trim() === 'ready',
      'Unrecognized PostgreSQL PID file.',
    );
    privatePath(host, true);
    const address = join(host, '.s.PGSQL.' + port);
    const s = fs.lstatSync(address);
    check(
      s.isSocket() &&
        platform.isPrivate(s, 0o700) &&
        read(address + '.lock')
          .split('\n', 5)
          .join('\n') === lines.slice(0, 5).join('\n'),
      'Wrong PostgreSQL socket identity.',
    );
  },

  // Prove that the PID is the actual parent of our authenticated backend.
  // A stale PID, even one pointing to another postgres, is not a stop authority.
  owns({ pid }, backend) {
    const [parent, uid] = ps(backend, 'ppid', 'uid').split(/\s+/);
    return parent === String(pid) && uid === String(process.getuid?.());
  },

  async previous({ home, bin }, cluster, pid) {
    const host = record(home);
    if (platform.alive(pid)) {
      check(
        ps(pid, 'command').startsWith(
          join(bin, 'postgres') + ' -D ' + join(cluster.root, 'pg') + ' ',
        ),
        'Unknown process. Stop the original server manually.',
      );
      return { cluster, pid, host, port };
    }
    if (exists(host)) {
      // Leave the data directory PID file to PostgreSQL's own crash recovery.
      privatePath(host, true);
      const file = join(host, '.s.PGSQL.' + port);
      if (exists(file + '.lock')) {
        privatePath(file + '.lock');
        check(read(file + '.lock').split('\n')[0] === String(pid), 'Unknown stale socket.');
        if (exists(file) && fs.lstatSync(file).isSocket()) fs.unlinkSync(file);
        fs.unlinkSync(file + '.lock');
      }
      fs.rmdirSync(host);
    }
  },

  confirm({ home }, { host }) {
    check(record(home) === host, 'Changed socket record.');
  },
  release({ home }, { host }) {
    fs.rmdirSync(host);
    fs.unlinkSync(join(home, 'socket'));
  },
  discard({ home }) {
    const path = join(home, 'socket');
    if (!exists(path)) return;
    fs.rmSync(record(home), { recursive: true, force: true });
    fs.unlinkSync(path);
  },
};
