/**
 * Runtimes that share one connection file: the file always names one that
 * runs, and none removes another's.
 */
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as afterCallbacks } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConnectionFile } from '@/runtime/contract';
import { holdConnectionFile } from '@/runtime/server/connection-file';

const TIMING = { checkIntervalMs: 20, staleMs: 200 };

let directory: string;
let file: string;
const cleanup: Array<() => unknown> = [];

beforeEach(() => {
  // Checks run, and files age, only in `pass`. A slow machine cannot make a runtime look gone.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.spyOn(globalThis, 'fetch');
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-connection-'));
  file = path.join(directory, 'nested', 'connection.json');
});
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
  fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const holder = () =>
  fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as ConnectionFile).token : null;

/** Let this much time pass, with every check that is due and the requests it makes. */
async function pass(ms: number, afterCheck = () => {}) {
  for (let elapsed = 0; elapsed < ms; elapsed += TIMING.checkIntervalMs) {
    vi.advanceTimersByTime(TIMING.checkIntervalMs);
    await Promise.allSettled(vi.mocked(fetch).mock.results.map(({ value }) => value));
    await afterCallbacks();
    afterCheck();
  }
}
const nextCheck = () => pass(TIMING.checkIntervalMs);

/** A runtime that answers with its own token only. */
async function runtime(token: string) {
  const server: Server = createServer((req, res) => {
    res.writeHead(req.headers.authorization === `Bearer ${token}` ? 200 : 401).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const held = await holdConnectionFile(
    file,
    {
      version: 1,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token,
      pid: process.pid,
      contractVersion: '0',
      startedAt: new Date().toISOString(),
    },
    TIMING,
  );
  const stopListening = () => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanup.push(() => held.release(), stopListening);
  return { release: () => held.release(), stopListening };
}

describe('the connection file of several runtimes', () => {
  it('stays with the one that runs, whoever starts or stops next to it', async () => {
    const first = await runtime('first');
    // Windows has no such mode bits; tests/server/private-path.test.ts reads its access list.
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const second = await runtime('second');
    expect(holder()).toBe('first');
    second.release();
    expect(holder()).toBe('first');

    const third = await runtime('third');
    first.release();
    await nextCheck();
    expect(holder()).toBe('third');
    third.release();
    await pass(3 * TIMING.checkIntervalMs);
    expect(holder()).toBeNull();
  });

  it('is taken over from one that was killed: at once by a new one, soon by a running one', async () => {
    fs.mkdirSync(path.dirname(file));
    const dead = { version: 1, url: 'http://127.0.0.1:9', token: 'dead', pid: 1 };
    fs.writeFileSync(file, JSON.stringify(dead));
    await runtime('new');
    expect(holder()).toBe('new');

    fs.writeFileSync(file, JSON.stringify(dead));
    fs.utimesSync(file, new Date(), new Date());
    // It may be a runtime this machine cannot reach, so it gets the time to touch its file.
    await pass(TIMING.staleMs - TIMING.checkIntervalMs, () => expect(holder()).toBe('dead'));
    await pass(2 * TIMING.checkIntervalMs);
    expect(holder()).toBe('new');
  });

  it('does not go back and forth between runtimes that cannot reach each other', async () => {
    const first = await runtime('first');
    await first.stopListening();
    const second = await runtime('second');
    await second.stopListening();
    expect(holder()).toBe('second');
    await pass(3 * TIMING.staleMs, () => expect(holder()).toBe('second'));
  });

  it('is written again when it is lost, or not a connection file', async () => {
    await runtime('only');
    fs.rmSync(file);
    await nextCheck();
    expect(holder()).toBe('only');
    fs.writeFileSync(file, 'not json');
    await nextCheck();
    expect(holder()).toBe('only');
  });

  it('does not stop a runtime that cannot write it', async () => {
    fs.writeFileSync(path.join(directory, 'nested'), 'a file where the directory should be');
    const held = await runtime('unwritable');
    expect(fs.existsSync(file)).toBe(false);
    fs.rmSync(path.join(directory, 'nested'));
    await nextCheck();
    expect(holder()).toBe('unwritable');
    held.release();
    expect(holder()).toBeNull();
  });
});
