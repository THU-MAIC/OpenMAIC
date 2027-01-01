#!/usr/bin/env node
/**
 * OpenMAIC as `docker compose` starts it, in one container, or with `worker` as
 * `docker compose --profile worker` does, with the background workers in another:
 * load the page, generate a course through the API, then stop the container with
 * the workers in the middle of a second one, which has to hand it back, and start
 * it again to finish it. Also kill it in the middle of a third one. Only the
 * model is a fake.
 *
 *     node scripts/smoke-test-runtime-compose.mjs <image> [worker]
 *
 * Needs Docker and nothing installed. It works in a directory and a Compose
 * project of its own and removes both.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [image, profile] = process.argv.slice(2);
assert.ok(image, 'Usage: node scripts/smoke-test-runtime-compose.mjs <image> [worker]');
/** The service whose container the workers are in. */
const host = profile ?? 'openmaic';

// Node runs the TypeScript below as it is, but wants the extension of an import.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith('.')) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});
const { createRuntimeClient } = await import('../runtime/contract/generated/sdk.ts');
const { startFakeModel } = await import('../tests/kernel/server/_model.ts');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = mkdtempSync(path.join(tmpdir(), 'openmaic-compose-'));
const started = Date.now();
const say = (text) => console.log(`${((Date.now() - started) / 1000).toFixed(0)} s: ${text}`);
const compose = (...args) =>
  execFileSync(
    'docker',
    ['compose', '-p', 'openmaic-smoke', ...(profile ? ['--profile', profile] : []), ...args],
    {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );

/** Ask again until `probe` answers something. */
async function until(what, seconds, probe) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  for (;;) {
    const found = await probe().catch((error) => void (last = error));
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Not after ${seconds} s: ${what}`, { cause: last });
    await delay(200);
  }
}

// Slow enough to stop the workers while the outline is being written.
const model = await startFakeModel(300);
// The fake listens on this machine's loopback, which a container does not reach.
const relay = createServer((socket) => {
  const upstream = connect(Number(new URL(model.baseUrl).port), '127.0.0.1');
  socket.pipe(upstream).pipe(socket);
  socket.on('error', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
});
await new Promise((resolve) => relay.listen(0, '0.0.0.0', resolve));

try {
  for (const file of ['docker-compose.yml', 'docker-compose.defaults.env']) {
    cpSync(path.join(ROOT, file), path.join(directory, file));
  }
  const write = (file, lines) => writeFileSync(path.join(directory, file), `${lines.join('\n')}\n`);
  write('.env.local', [
    'ALLOW_LOCAL_NETWORKS=true',
    ...(profile ? ['OPENMAIC_RUNTIME_ROLE=api'] : []),
  ]);
  write('openmaic.yml', [
    'providers:',
    '  fake:',
    '    preset: openai-compatible',
    `    baseUrl: http://model.internal:${relay.address().port}/v1`,
    '    models: [fake]',
    'slots:',
    '  llm: fake:fake',
  ]);
  const service = {
    image,
    extra_hosts: ['model.internal:host-gateway'],
    volumes: ['./openmaic.yml:/app/openmaic.yml:ro'],
  };
  write('docker-compose.override.yml', [
    JSON.stringify({ services: { openmaic: service, worker: service } }),
  ]);

  compose('up', '--detach', '--no-build', '--quiet-pull');
  const client = createRuntimeClient({ baseUrl: 'http://127.0.0.1:3000/api' });
  await until('the API answers', 90, () => client.getCapabilities());
  say('the API answers');

  const page = await fetch('http://127.0.0.1:3000/');
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(html, /window\.__OPENMAIC_BOOTSTRAP__ = \{/);
  const [script] = /\/assets\/index-[\w-]+\.js/.exec(html) ?? [];
  const asset = await fetch(`http://127.0.0.1:3000${script}`);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.match(asset.headers.get('cache-control'), /immutable/);
  say('the page and its script load');

  const start = async (idempotencyKey) => {
    const body = { requirement: 'Teach photosynthesis', outlineReview: 'auto' };
    return (await client.startGeneration({ idempotencyKey, body })).resource.id;
  };
  const completed = (id) =>
    until(`generation ${id} completes`, 90, async () => {
      const { state, error } = await client.getGenerationSnapshot({ id });
      assert.ok(!error, JSON.stringify(error));
      return state === 'completed';
    });

  await completed(await start('first'));
  say('generated a course');

  const working = async (idempotencyKey) => {
    const id = await start(idempotencyKey);
    await until(`the workers have ${id}`, 30, async () =>
      compose('logs', host).includes(`claimed ${id}`),
    );
    await delay(1000);
    return id;
  };
  const second = await working('second');
  compose('stop', host);
  const [stopped] = compose('ps', '--all', '--format', '{{.Service}} {{.ExitCode}}')
    .split('\n')
    .filter((line) => line.startsWith(`${host} `));
  // 137 would be the end of the grace period.
  assert.equal(stopped, `${host} 143`);
  assert.match(compose('logs', host), new RegExp(`${second}: interrupted`));
  say('the workers stopped and handed the second course back');

  compose('start', host);
  await completed(second);
  say('started again and finished it');

  const third = await working('third');
  compose('kill', '--signal', 'SIGKILL', host);
  compose('start', host);
  await completed(third);
  say('killed the workers: started again, they finished the third course');

  if (profile) assert.doesNotMatch(compose('logs', 'openmaic'), /GenerationRunner/);
  assert.deepEqual(model.unexpected, []);
} catch (error) {
  // First, so that nothing below can hide it.
  console.error(error);
  process.exitCode = 1;
  console.log(compose('logs', '--tail', '80'));
} finally {
  compose('down', '--volumes', '--timeout', '5');
  rmSync(directory, { recursive: true, force: true });
}
process.exit();
