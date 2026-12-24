// What a new user does after `pnpm install`, with nothing else configured:
// `pnpm dev` on the bundled database. CI runs it on every platform with a package.
//   node tests/launcher/first-start.mjs create   start, create a course, stop
//   node tests/launcher/first-start.mjs reopen   start again and find that course
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
assert(['create', 'reopen'].includes(mode), 'Usage: first-start.mjs create|reopen');
const name = 'First start';
const { DATABASE_URL: _url, OPENMAIC_PG_BIN: _bin, ...env } = process.env;
// A platform without a published package.
if (env.OPENMAIC_TEST_PG_BIN) env.OPENMAIC_PG_BIN = env.OPENMAIC_TEST_PG_BIN;
const onWindows = process.platform === 'win32';
const child = spawn('pnpm dev', {
  env,
  shell: true,
  // A process group, or on Windows a console, of its own.
  ...(onWindows ? { windowsHide: true } : { detached: true }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
const closed = once(child, 'close');
let output = '';
for (const stream of [child.stdout, child.stderr])
  stream.on('data', (chunk) => {
    output += chunk;
    process.stderr.write(chunk);
  });
// Ctrl-C reaches the whole foreground group of a terminal.
const signal = (name) => {
  if (!onWindows) return process.kill(-child.pid, name);
  const script = fileURLToPath(new URL('ctrl-c.ps1', import.meta.url));
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, String(child.pid)];
  assert.equal(spawnSync('powershell', args, { stdio: 'inherit' }).status, 0, 'Ctrl-C failed.');
};

async function until(find, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(250)) {
    const found = find();
    if (found) return found;
    assert(child.exitCode === null, 'pnpm dev exited: ' + what);
  }
  throw new Error('Timed out: ' + what);
}

async function request(url, init) {
  // The first request of a page compiles it, which took 105 s on an Intel Mac runner.
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(300000) });
  assert(response.ok, `${url} answered ${response.status}`);
  return response;
}

try {
  const [, web] = await until(
    () => /^Open (http\S+)$/m.exec(output),
    330000,
    'waiting for the address',
  );
  assert.equal(output.includes('Creating an empty database'), mode === 'create');
  const courses = web + '/api/v1/courses';
  if (mode === 'create')
    await request(courses, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'first-start' },
      body: JSON.stringify({ name }),
    });
  const list = await (await request(courses)).json();
  assert.deepEqual(
    list.courses.map((course) => course.name),
    [name],
  );
  await request(web);
  signal('SIGINT');
  assert(await Promise.race([closed, delay(60000, undefined, { ref: false })]), 'It did not stop.');
  console.log(mode + ': passed');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (child.exitCode === null) signal('SIGTERM');
}
