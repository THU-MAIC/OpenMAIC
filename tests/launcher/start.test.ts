/**
 * `pnpm dev` and `pnpm start` with a configured database, as real processes: the
 * built Runtime, and Vite with a site that only says what it was given. Nothing
 * here needs a database: the workers keep retrying an unreachable one.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TIMEOUT_MS = 90_000;
const onWindows = process.platform === 'win32';

let directory: string;
let launcher: ChildProcess;
let output: string;
let port: number;

const file = (name: string) => path.join(directory, name);
const json = (name: string) => JSON.parse(fs.readFileSync(file(name), 'utf8'));
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

function start(command: 'dev' | 'start', env: Record<string, string> = {}, args: string[] = []) {
  const all = [path.resolve('launcher/app.mjs'), command, '-p', String(port), ...args];
  launcher = spawn(process.execPath, all, {
    cwd: directory,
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

async function written(name: string) {
  await expect
    .poll(() => fs.existsSync(file(name)) || launcher.exitCode !== null, { timeout: TIMEOUT_MS })
    .toBe(true);
  expect(launcher.exitCode, output).toBeNull();
  return json(name);
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic launcher é '));
  port = await freePort();
});
afterEach(async () => {
  // Its processes stop by themselves when it is gone.
  const pids = ['web.json', 'connection.json'].flatMap((name) =>
    fs.existsSync(file(name)) ? [json(name).pid as number] : [],
  );
  launcher.kill('SIGKILL');
  await expect.poll(() => pids.some(alive), { timeout: 30_000 }).toBe(false);
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 40_000);

describe('pnpm dev', () => {
  beforeEach(() => {
    fs.writeFileSync(file('index.html'), '<title>Test site</title>');
    fs.writeFileSync(
      file('vite.config.mjs'),
      `import fs from 'node:fs';
      const url = process.env.OPENMAIC_DEV_RUNTIME_URL;
      function configureServer(server) {
        process.once('SIGTERM', () => fs.writeFileSync(${JSON.stringify(file('web-stopped'))}, ''));
        server.httpServer.once('listening', () => {
          const written = ${JSON.stringify(file('web.json'))};
          fs.writeFileSync(written + '.tmp', JSON.stringify({ url, pid: process.pid }));
          fs.renameSync(written + '.tmp', written);
        });
      }
      export default {
        plugins: [{ name: 'say', configureServer }],
        server: { strictPort: true, proxy: { '/api': url } },
      };`,
    );
  });

  const started = async (env: Record<string, string> = {}) => {
    const exited = start('dev', { OPENMAIC_RUNTIME_PORT: '0', ...env });
    const web = await written('web.json');
    return { exited, web, runtime: json('connection.json') };
  };

  it(
    'has Vite pass requests on to the Runtime, and stops both when asked',
    async () => {
      const { exited, web, runtime } = await started();
      expect(web.url).toBe(runtime.url);
      const site = `http://127.0.0.1:${port}`;
      expect(await (await fetch(site)).text()).toContain('Test site');
      const headers = { 'accept-language': 'en-US' };
      const bootstrap = await fetch(`${site}/api/bootstrap`, { headers });
      expect(await bootstrap.json()).toMatchObject({ homeMode: 'classic', locale: 'en-US' });

      // Windows has no signal to send: whoever started the launcher disconnects instead.
      if (onWindows) launcher.disconnect();
      else launcher.kill('SIGTERM');
      expect(await exited, output).toEqual([0, null]);
      expect(fs.existsSync(file('web-stopped'))).toBe(true);
      expect(fs.existsSync(file('connection.json'))).toBe(false);
    },
    TIMEOUT_MS + 30_000,
  );

  it.each(['Runtime', 'website'])(
    'stops the other one and fails when the %s ends',
    async (name) => {
      const { exited, web, runtime } = await started();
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
      const { exited, web, runtime } = await started();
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

  it.each([
    [{ OPENMAIC_RUNTIME_SERVICE_KEY: 'short' }, 'must be at least 32 characters'],
    [{ OPENMAIC_RUNTIME_ROLE: 'worker' }, 'answers no page'],
  ])(
    'fails without the website when the Runtime cannot serve it (%o)',
    async (env, message) => {
      const [code] = await start('dev', env as Record<string, string>);
      expect(code).toBe(1);
      expect(output).toContain(message);
      expect(fs.existsSync(file('web.json'))).toBe(false);
    },
    TIMEOUT_MS,
  );
});

describe('pnpm start', () => {
  const build = () => {
    fs.mkdirSync(file('dist/web/assets'), { recursive: true });
    fs.writeFileSync(
      file('dist/web/index.html'),
      '<head><!--OPENMAIC_HEAD--><!--OPENMAIC_BOOTSTRAP--></head>',
    );
    fs.writeFileSync(file('dist/web/assets/index-B4x9_kQz.js'), 'let a');
  };

  it(
    'serves the website and the API from one process',
    async () => {
      build();
      const exited = start('start', {}, ['-H', '127.0.0.1']);
      const { url, pid } = await written('connection.json');
      expect(url).toBe(`http://127.0.0.1:${port}`);
      expect(pid).toBe(launcher.pid);
      for (const page of ['/', '/workspace', '/classroom/some-course']) {
        const answer = await fetch(url + page, { headers: { 'accept-language': 'en-US' } });
        expect(answer.status).toBe(200);
        expect(answer.headers.get('x-frame-options')).toBe('SAMEORIGIN');
        const html = await answer.text();
        expect(html).toContain('<title>OpenMAIC</title>');
        expect(html).toContain('window.__OPENMAIC_BOOTSTRAP__ = {"locale":"en-US"');
      }
      expect(await (await fetch(url + '/assets/index-B4x9_kQz.js')).text()).toBe('let a');
      expect((await fetch(url + '/api/health')).status).toBe(200);
      expect((await fetch(url + '/api/v1/capabilities')).status).toBe(200);
      if (onWindows) return;
      launcher.kill('SIGTERM');
      expect(await exited).toEqual([143, null]);
      expect(fs.existsSync(file('connection.json'))).toBe(false);
    },
    TIMEOUT_MS + 30_000,
  );

  it('says how to build the website when it is not', async () => {
    const [code] = await start('start');
    expect(code).toBe(1);
    expect(output).toContain('pnpm build');
  }, 30_000);
});
