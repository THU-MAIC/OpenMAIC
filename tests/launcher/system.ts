// How the launcher suites reach a server, and stop a launcher, on each system.
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';

/**
 * Tests for one system only stand behind `if`. The lifecycle job in storage-pg-contract.yml
 * fails on any skipped test, so that none can be lost unnoticed.
 */
export const onWindows = process.platform === 'win32';
const read = (path: string) => fs.readFileSync(path, 'utf8');

/** Where the last server of a home listens: a new socket directory or a new port every time. */
export function address(home: string) {
  if (!onWindows) return { host: read(join(home, 'socket')), port: 5467 };
  const port = Number(read(join(home, 'instance/pg/postmaster.pid')).split('\n')[3]);
  return { host: '127.0.0.1', port };
}

/** Windows has no signals. A launcher also stops when its parent process ends or lets go. */
export function interrupt(child: ChildProcess, signal: NodeJS.Signals) {
  if (!onWindows) child.kill(signal);
  else if (child.connected) child.disconnect();
}

/** For directories that a program has just used. Antivirus software may still read them. */
export const remove = (path: string) =>
  fs.rmSync(path, { recursive: true, maxRetries: 20, retryDelay: 250 });
