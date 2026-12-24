/**
 * The launcher of the Runtime and the web server as real processes: the built
 * Runtime, and a stand-in for Next that only says what it was given. Nothing
 * here needs a database: the workers keep retrying an unreachable one.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, expect, it } from 'vitest';

const TIMEOUT_MS = 90_000;
const onWindows = process.platform === 'win32';

let directory: string;
let launcher: ChildProcess;
let output: string;

const file = (name: string) => path.join(directory, name);
const json = (name: string) => JSON.parse(fs.readFileSync(file(name), 'utf8'));
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

function start(env: Record<string, string> = {}) {
  const web = file('web server.mjs');
  fs.writeFileSync(
    web,
    `import fs from 'node:fs';
    const { OPENMAIC_RUNTIME_URL: url, OPENMAIC_RUNTIME_SERVICE_KEY: key } = process.env;
    process.once('SIGTERM', () => {
      fs.writeFileSync(${JSON.stringify(file('web-stopped'))}, '');
      process.exit(143);
    });
    setInterval(() => {}, 1000);
    const written = ${JSON.stringify(file('web.json'))};
    fs.writeFileSync(written + '.tmp', JSON.stringify({ url, key, pid: process.pid }));
    fs.renameSync(written + '.tmp', written);`,
  );
  const start = pathToFileURL(path.resolve('launcher/start.mjs')).href;
  fs.writeFileSync(
    file('launcher.mjs'),
    `import { startWithRuntime } from ${JSON.stringify(start)};
    try {
      console.log('started: ' + (await startWithRuntime(${JSON.stringify(web)})));
      if (process.connected) process.disconnect();
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }`,
  );
  launcher = spawn(process.execPath, [file('launcher.mjs')], {
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      DATABASE_URL: 'postgres://openmaic:unused@127.0.0.1:9/openmaic',
      OPENMAIC_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
      OPENMAIC_RUNTIME_CONNECTION_FILE: file('connection.json'),
      ...env,
    } as unknown as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  output = '';
  for (const stream of [launcher.stdout!, launcher.stderr!])
    stream.on('data', (chunk) => (output += chunk));
  return once(launcher, 'exit');
}

async function started() {
  await expect
    .poll(() => fs.existsSync(file('web.json')) || launcher.exitCode !== null, {
      timeout: TIMEOUT_MS,
    })
    .toBe(true);
  expect(launcher.exitCode, output).toBeNull();
  return { web: json('web.json'), runtime: json('connection.json') };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic launcher é '));
});
afterEach(async () => {
  // Its processes stop by themselves when it is gone.
  const pids = ['web.json', 'connection.json'].flatMap((name) =>
    fs.existsSync(file(name)) ? [json(name).pid as number] : [],
  );
  launcher.kill('SIGKILL');
  await expect.poll(() => pids.some(alive), { timeout: 30_000 }).toBe(false);
  fs.rmSync(directory, { recursive: true, force: true });
}, 40_000);

it(
  'gives the web server the Runtime and a key made up for it, and stops both when asked',
  async () => {
    const exited = start();
    const { web, runtime } = await started();
    expect(web.url).toBe(runtime.url);
    expect(web.key).toMatch(/^[0-9a-f]{64}$/);
    const principal = { ownerId: 'user-1', kind: 'user', roles: [], assurance: 'verified' };
    const response = await fetch(`${web.url}/v1/capabilities`, {
      headers: {
        authorization: `Bearer ${web.key}`,
        'x-openmaic-principal': Buffer.from(JSON.stringify(principal)).toString('base64url'),
      },
    });
    expect((await response.json()).principal).toEqual({ ...principal, channel: 'service' });
    expect(output).not.toContain(web.key);

    // Windows has no signal to send: whoever started the launcher disconnects instead.
    if (onWindows) launcher.disconnect();
    else launcher.kill('SIGTERM');
    expect(await exited, output).toEqual([0, null]);
    expect(fs.existsSync(file('web-stopped'))).toBe(true);
    expect(fs.existsSync(file('connection.json'))).toBe(false);
  },
  TIMEOUT_MS + 30_000,
);

it.each(['Runtime', 'web server'])(
  'stops the other one and fails when the %s ends',
  async (name) => {
    const exited = start();
    const { web, runtime } = await started();
    process.kill(name === 'Runtime' ? runtime.pid : web.pid, 'SIGKILL');
    expect(await exited).toEqual([1, null]);
    expect(output).toMatch(new RegExp(`The ${name} exited \\((SIGKILL|1)\\)`));
    // The other one had its ordinary shutdown.
    if (name === 'Runtime') expect(fs.existsSync(file('web-stopped'))).toBe(true);
    else expect(fs.existsSync(file('connection.json'))).toBe(false);
    expect([web.pid, runtime.pid].some(alive)).toBe(false);
  },
  TIMEOUT_MS + 30_000,
);

it(
  'leaves neither behind when it is killed itself',
  async () => {
    const exited = start();
    const { web, runtime } = await started();
    launcher.kill('SIGKILL');
    await exited;
    await expect.poll(() => [web.pid, runtime.pid].some(alive), { timeout: 30_000 }).toBe(false);
    // Windows ends them together with the launcher, before they can shut down.
    if (onWindows) return;
    expect(fs.existsSync(file('web-stopped'))).toBe(true);
    expect(fs.existsSync(file('connection.json'))).toBe(false);
  },
  TIMEOUT_MS + 30_000,
);

it(
  'fails without a web server when the Runtime cannot start',
  async () => {
    const [code] = await start({ OPENMAIC_RUNTIME_SERVICE_KEY: 'short' });
    expect(code).toBe(1);
    expect(output).toContain('OPENMAIC_RUNTIME_SERVICE_KEY must be at least 32 characters');
    expect(fs.existsSync(file('web.json'))).toBe(false);
  },
  TIMEOUT_MS,
);

it('starts nothing when the operator names a Runtime', async () => {
  const [code] = await start({ OPENMAIC_RUNTIME_URL: 'http://127.0.0.1:4000' });
  expect(code).toBe(0);
  expect(output).toContain('started: false');
  expect(fs.existsSync(file('web.json'))).toBe(false);
}, 30_000);
