// Windows: a new free port on 127.0.0.1 for every start, because Node cannot open Unix sockets
// there. Other accounts of the computer can reach the port, but not log in without the random
// SCRAM password.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { check, exists, privatePath, read } from './files';
import { tool } from '../../cli/windows';
import { platform, running } from './platform';
import type { Running, Transport } from './transport';

const host = '127.0.0.1';
const pidFile = (root: string) => join(root, 'pg/postmaster.pid');

async function freePort() {
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

/** What the PID file says. The server adds the address and its state while it starts. */
function recorded(cluster: Running['cluster']) {
  let lines: string[];
  try {
    lines = read(pidFile(cluster.root)).split(/\r?\n/);
  } catch {
    return; // It is gone, or being written.
  }
  const [pid, data, , port, , address, , status] = lines;
  if (resolve(data ?? '') !== join(cluster.root, 'pg')) return;
  const ready = address === host && status?.trim() === 'ready';
  return { cluster, host, pid: Number(pid), port: Number(port), ready };
}

/** Whether this very process has the port. Anything else there must not get our password. */
function listens({ pid, port }: Pick<Running, 'pid' | 'port'>) {
  // The name of the state depends on the display language. Only a listener has no peer.
  const row = new RegExp(
    `^\\s*TCP\\s+127\\.0\\.0\\.1:${port}\\s+0\\.0\\.0\\.0:0\\s.*\\s${pid}\\s*$`,
    'm',
  );
  return row.test(tool('netstat', ['-ano', '-p', 'TCP']));
}

/**
 * Waits for the processes of a killed server. A busy one does not notice that its server is
 * gone. Until it ends it keeps the shared memory, without which no new server can start, and
 * the log, for which pg_ctl waits only 30 seconds.
 */
async function released(log: string) {
  const deadline = Date.now() + 120_000;
  for (let waiting = false; exists(log); waiting = true) {
    try {
      return fs.closeSync(fs.openSync(log, 'r+'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
    }
    if (!waiting) console.error('Waiting for the previous database server to end.');
    check(Date.now() < deadline, `A previous database server, or another program, uses ${log}`);
    await delay(250);
  }
}

export const loopback: Transport = {
  auth: ['--auth-local=reject', '--auth-host=scram-sha-256'],
  rules: [
    `host postgres oma_admin ${host}/32 scram-sha-256`,
    `host openmaic openmaic ${host}/32 scram-sha-256`,
    'local all all reject',
    'host all all all reject',
  ],
  url: ({ port }, password) =>
    `postgresql://openmaic:${password}@${host}:${port}/openmaic?sslmode=disable`,
  isLocal: "current_setting('listen_addresses') = $1 AND host(inet_server_addr()) = $1",

  async launch({ home, bin }, cluster) {
    const log = join(home, 'server.log');
    if (exists(log)) privatePath(log);
    await released(log);
    const deadline = Date.now() + 120_000;
    for (;;) {
      const port = await freePort();
      const from = exists(log) ? fs.statSync(log).size : 0;
      // postgres refuses to run as an administrator. pg_ctl gives those rights up first.
      // The server would keep a pipe of ours open, so take no output here.
      const starter = spawn(
        join(bin, platform.program('pg_ctl')),
        [
          ...['start', '-w', '-t', '60', '-D', join(cluster.root, 'pg'), '-l', log],
          ...['-o', `-h ${host} -p ${port} -c log_min_error_statement=panic`],
        ],
        { env: platform.env, stdio: 'ignore', windowsHide: true },
      );
      const [code] = await once(starter, 'exit');
      // Its success can mean the PID file of a server that was just killed. Only a file with
      // the new port is about this server, which may still need a moment to write it.
      const patience = Date.now() + (code === 0 ? 5000 : 0);
      for (;;) {
        const server = recorded(cluster);
        if (server?.port === port && server.ready) return server;
        if (server?.port !== port && Date.now() >= patience) break;
        check(Date.now() < deadline, `PostgreSQL is still starting. Inspect ${log}`);
        await delay(100);
      }
      const output = exists(log) ? fs.readFileSync(log).subarray(from).toString() : '';
      const reason = output
        .match(/(?:FATAL|PANIC): .*/g)
        ?.at(-1)
        ?.trim();
      // Another program can take the port after we chose it.
      check(
        reason?.includes('could not create any TCP') && Date.now() < deadline,
        `PostgreSQL startup failed. ${reason ? reason + ' ' : ''}Inspect ${log}`,
      );
    }
  },

  verify(server) {
    privatePath(pidFile(server.cluster.root));
    const found = recorded(server.cluster);
    check(
      found?.ready && found.pid === server.pid && found.port === server.port,
      'Unrecognized PostgreSQL PID file.',
    );
    check(listens(server), 'Another process has the port of PostgreSQL.');
  },
  owns: () => true, // The port of its process has accepted our password.

  async previous(options, cluster) {
    const server = recorded(cluster);
    // Otherwise it has ended, whatever has its PID or its port now. Should it only be stuck,
    // PostgreSQL itself refuses to start a second server in the same data directory.
    if (server?.ready && running(server.pid, ['ESRCH', 'EPERM']) && listens(server)) return server;
  },

  confirm() {},
  release() {},
  discard() {},
};
