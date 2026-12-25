/**
 * Smoke test of the Runtime process itself (`pnpm runtime`): the standalone
 * entry with its workers and HTTP listener, as an operator starts it.
 *
 * No database is needed: the workers keep retrying an unreachable one, and
 * capabilities read nothing from it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import vm from 'node:vm';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { encodePrincipal, type ConnectionFile } from '@/runtime/contract/generated/sdk';

const BOOT_TIMEOUT_MS = 90_000;
const SERVICE_KEY = 'k'.repeat(48);

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-runtime-smoke-'));
const children = new Set<ChildProcess>();
const itOnPosix = it.skipIf(process.platform === 'win32');

interface Started {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
}

function startRuntime(
  name: string,
  env: Record<string, string>,
  wrap = (command: string[]) => command,
): Started {
  const [file, ...args] = wrap([process.execPath, '--enable-source-maps', 'runtime/run.mjs']);
  const child = spawn(file!, args, {
    cwd: process.cwd(),
    // As `pnpm runtime` starts it: no NODE_ENV.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? directory,
      // Unreachable: the workers log and retry; nothing here needs it.
      DATABASE_URL: 'postgres://openmaic:unused@127.0.0.1:9/openmaic',
      OPENMAIC_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
      OPENMAIC_RUNTIME_CONNECTION_FILE: path.join(directory, name, 'connection.json'),
      ...env,
    } as Record<string, string> as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', (code) => {
      children.delete(child);
      resolve(code);
    }),
  );
  return { child, output: () => output, exited };
}

async function connectionOf(name: string, started: Started): Promise<ConnectionFile> {
  const file = path.join(directory, name, 'connection.json');
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (started.child.exitCode !== null) {
      throw new Error(`The runtime exited early:\n${started.output()}`);
    }
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as ConnectionFile;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No connection file after ${BOOT_TIMEOUT_MS} ms:\n${started.output()}`);
}

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('the runtime process on loopback', () => {
  let started: Started;
  let connection: ConnectionFile;

  beforeAll(async () => {
    started = startRuntime('loopback', { OPENMAIC_APP_ORIGIN: 'http://127.0.0.1:3000' });
    connection = await connectionOf('loopback', started);
  }, BOOT_TIMEOUT_MS + 5_000);

  it('writes a connection file only its owner can read', () => {
    expect(connection).toMatchObject({ version: 1, pid: started.child.pid });
    expect(connection.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(directory, 'loopback', 'connection.json')).mode;
      expect(mode & 0o777).toBe(0o600);
    }
  });

  it('answers capabilities with the principal for the local token', async () => {
    const response = await fetch(`${connection.url}/v1/capabilities`, {
      headers: { authorization: `Bearer ${connection.token}` },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.contractVersion).toBe(connection.contractVersion);
    expect(body.principal).toEqual({
      ownerId: 'local',
      kind: 'user',
      roles: ['course:publish'],
      assurance: 'verified',
      channel: 'local',
    });
  });

  it('answers 401 without a token or with a wrong one', async () => {
    const attempts: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${connection.token}x` },
    ];
    for (const headers of attempts) {
      const response = await fetch(`${connection.url}/v1/capabilities`, { headers });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
      });
    }
  });

  it('serves previews on the port it was given, apart from the API', async () => {
    const { port } = new URL(connection.url);
    const visit = async (url: string, host: string, headers = {}) => {
      const request = http.get(connection.url + url, { headers: { host, ...headers } });
      const [response] = (await once(request, 'response')) as [http.IncomingMessage];
      return { status: response.statusCode, body: await text(response) };
    };
    const id = '12345678-1234-1234-1234-123456789012';
    const token = { authorization: `Bearer ${connection.token}` };
    const shell = await visit('/__openmaic_preview', `${id}.localhost:${port}`);
    expect(shell.status).toBe(200);
    // The build names functions with a helper that the browser does not have.
    expect(shell.body).not.toContain('__name');
    const [, script] = /<script[^>]*>([^]*)<\/script>/.exec(shell.body)!;
    expect(() => new vm.Script(script)).not.toThrow();
    expect((await visit('/v1/capabilities', `${id}.localhost:${port}`, token)).status).toBe(403);
    expect((await visit('/v1/capabilities', `localhost:${port}`, token)).status).toBe(200);
    expect((await visit('/__openmaic_preview', `localhost:${port}`)).status).toBe(401);
  });

  // Windows has no SIGTERM: `kill` ends the process at once. scripts/smoke-test-windows-serve.ps1
  // checks the shutdown there.
  itOnPosix(
    'stops on SIGTERM and removes its connection file',
    async () => {
      started.child.kill('SIGTERM');
      await started.exited;
      expect(fs.existsSync(path.join(directory, 'loopback', 'connection.json'))).toBe(false);
    },
    60_000,
  );
});

describe('the runtime process on every interface', () => {
  it(
    'refuses to start without a credential for remote callers',
    async () => {
      const started = startRuntime('open', { OPENMAIC_RUNTIME_HOST: '0.0.0.0' });
      expect(await started.exited).toBe(1);
      expect(started.output()).toMatch(/OPENMAIC_RUNTIME_SERVICE_KEY/);
      expect(fs.existsSync(path.join(directory, 'open', 'connection.json'))).toBe(false);
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    'starts with the service key and acts for the owner the service names',
    async () => {
      const started = startRuntime('service', {
        OPENMAIC_RUNTIME_HOST: '0.0.0.0',
        OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
      });
      const connection = await connectionOf('service', started);
      const principal = {
        ownerId: 'user-1',
        kind: 'user' as const,
        roles: [],
        assurance: 'verified' as const,
      };
      const response = await fetch(`${connection.url}/v1/capabilities`, {
        headers: {
          authorization: `Bearer ${SERVICE_KEY}`,
          'x-openmaic-principal': encodePrincipal(principal),
        },
      });
      expect(response.status).toBe(200);
      expect((await response.json()).principal).toEqual({ ...principal, channel: 'service' });
      started.child.kill('SIGTERM');
      await started.exited;
    },
    BOOT_TIMEOUT_MS + 30_000,
  );
});

// Windows reports a closed console window as SIGHUP too, but `kill` cannot send it there.
describe.skipIf(process.platform === 'win32')('the runtime process in a closed terminal', () => {
  it(
    'shuts down on SIGHUP, also when it arrives twice',
    async () => {
      const started = startRuntime('hangup', {});
      await connectionOf('hangup', started);
      started.child.kill('SIGHUP');
      started.child.kill('SIGHUP');
      expect(await started.exited).toBe(143);
      expect(fs.existsSync(path.join(directory, 'hangup', 'connection.json'))).toBe(false);
    },
    BOOT_TIMEOUT_MS + 30_000,
  );

  it(
    'finishes its shutdown when what it logs has nowhere to go',
    async () => {
      // `script` runs a command in a terminal of its own, which ends with it. The
      // shell stays to write down how the runtime ended.
      const code = path.join(directory, 'exit-code');
      const shell = ['sh', '-c', `trap '' HUP; "$0" "$@"; echo $? > '${code}'`];
      const quoted = (args: string[]) =>
        args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
      const started = startRuntime('terminal', {}, (command) =>
        process.platform === 'darwin'
          ? ['script', '-q', '/dev/null', ...shell, ...command]
          : ['script', '-q', '-c', quoted([...shell, ...command]), '/dev/null'],
      );
      const { pid } = await connectionOf('terminal', started);
      started.child.kill('SIGKILL');
      // macOS tells only the shell, which leads the session here.
      process.kill(pid, 'SIGHUP');
      await expect
        .poll(() => fs.existsSync(code) && fs.readFileSync(code, 'utf8').trim(), {
          timeout: 30_000,
        })
        .toBe('143');
      expect(fs.existsSync(path.join(directory, 'terminal', 'connection.json'))).toBe(false);
    },
    BOOT_TIMEOUT_MS + 35_000,
  );
});
