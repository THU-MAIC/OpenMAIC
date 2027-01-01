#!/usr/bin/env node
/**
 * Start and stop the Runtime of a built server, without a database: it has to
 * find its build, every package it loads and the files it reads. Run in the
 * server's directory (the image's /app):
 *
 *     docker run --rm -v "$PWD/scripts:/smoke:ro" <image> node /smoke/smoke-test-runtime.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const directory = await mkdtemp(join(tmpdir(), 'openmaic-smoke-'));
const file = join(directory, 'connection.json');
const started = Date.now();
const child = spawn(process.execPath, ['--enable-source-maps', 'runtime/run.mjs'], {
  env: {
    ...process.env,
    // Unreachable: the workers log it and try again.
    DATABASE_URL: 'postgres://openmaic:unused@127.0.0.1:9/openmaic',
    OPENMAIC_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
    // Public listeners deliberately never publish a local token.
    OPENMAIC_RUNTIME_PUBLIC: 'false',
    OPENMAIC_RUNTIME_HOST: '127.0.0.1',
    OPENMAIC_RUNTIME_CONNECTION_FILE: file,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));
const exited = once(child, 'exit');
try {
  let connection;
  while (!connection) {
    assert.ok(child.exitCode === null && Date.now() - started < 60_000, `Not started:\n${output}`);
    await delay(50);
    connection = await readFile(file, 'utf8').then(JSON.parse, () => null);
  }
  console.log(`started in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  const response = await fetch(`${connection.url}/v1/capabilities`, {
    headers: { authorization: `Bearer ${connection.token}` },
  });
  assert.equal(response.status, 200);
  assert.doesNotMatch(output, /Building the Runtime|sources are newer|ERR_MODULE_NOT_FOUND/);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [143, null], output);
  console.log('answered, and stopped on SIGTERM');
} finally {
  child.kill('SIGKILL');
  await rm(directory, { recursive: true, force: true });
}
