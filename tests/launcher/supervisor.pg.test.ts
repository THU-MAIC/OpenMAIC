import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { APP_SCHEMA_STORES } from '@/lib/persistence/schema-stores';
import { openInstance } from '@/launcher/postgres/instance';
import { platform } from '@/launcher/postgres/platform';
import { managedPreview } from '@/launcher/supervisor';
import { address, interrupt, onWindows, remove } from './system';

/** The website's own front, without its workers. The routes of this fixture answer by themselves. */
const INSTRUMENTATION = `
  const own = /^\\/api\\/(storage|grants|sandbox\\/preview\\/resolve)$/;
  export async function register() {
    if (process.env.NEXT_RUNTIME !== 'nodejs') return;
    const { webFront } = await import('../lib/server/web-front.ts');
    const { setWebFront } = await import('../launcher/web-front.mjs');
    setWebFront((req, res, toNext) =>
      own.test(req.url) ? Promise.resolve(toNext()) : webFront(req, res, toNext),
    );
  }`;

const bin = process.env.OPENMAIC_TEST_PG_BIN!;
if (!bin && process.env.STORAGE_PG_CONTRACT_REQUIRED === '1')
  throw new Error('Missing OPENMAIC_TEST_PG_BIN');
const host = '127.0.0.1';
interface Ready {
  url: string;
  webUrl: string;
  pid: number;
  applied: number;
  connectionFile: string;
}

async function reserve() {
  const server = createServer((s) => s.destroy()).listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return { port: address.port, close: () => server.close() };
}

// Windows soon gives the number of an ended process to another program.
const gone = (pid: number) => !platform.alive(pid);

describe.skipIf(!bin)('managed foreground launcher', { timeout: 90000 }, () => {
  let home: string;
  let web: string;
  const managers = new Set<ChildProcess>();
  const file = (name: string) => join(home, name);
  const pidFile = () => file('instance/pg/postmaster.pid');
  const records = () => fs.readdirSync(file('processes'));
  // Without the oldest one, the migration, which ends before the others start.
  const services = () =>
    records()
      .filter((f) => f.startsWith('pid-'))
      .map((f) => ({ pid: Number(f.slice(4)), at: fs.statSync(file('processes/' + f)).mtimeMs }))
      .sort((one, other) => one.at - other.at)
      .slice(1)
      .map(({ pid }) => pid);

  beforeAll(() => {
    home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'local-')));
    // Use the real Next dev CLI, its server child and the application's web front.
    // Keep the fixture inside the workspace so Turbopack can resolve workspace packages.
    web = fs.mkdtempSync(join(process.cwd(), '.next-local-'));
    const storage = join(web, 'app/api/storage');
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(
      join(storage, 'route.js'),
      `
      import {LocalMaterialByteStore} from '../../../../lib/server/materials/bytes.ts';
      export async function GET(){
        await new LocalMaterialByteStore().put('marker', Buffer.from('managed'));
        return new Response('ok');
      }`,
    );
    // Real grants, database and gateway. Only the cloud provider is a stand-in.
    const resolver = join(web, 'app/api/sandbox/preview/resolve');
    fs.mkdirSync(resolver, { recursive: true });
    fs.writeFileSync(
      join(resolver, 'route.js'),
      `
      import {E2BCompatibleSandboxProvider as Provider} from '../../../../../../lib/server/sandbox/providers/e2b-compatible.ts';
      Provider.prototype.previewLifetime = async () => Date.now() + 600000;
      Provider.prototype.nativePreview = async () => ({url: 'https://127.0.0.1:1', headers: {'e2b-traffic-access-token': 'stand-in'}});
      export {POST} from '../../../../../../runtime/routes/sandbox-preview-resolve.ts';`,
    );
    const grants = join(web, 'app/api/grants');
    fs.mkdirSync(grants, { recursive: true });
    fs.writeFileSync(
      join(grants, 'route.js'),
      `
      import {randomUUID} from 'node:crypto';
      import {issuePreviewGrant} from '../../../../lib/server/sandbox/preview.ts';
      import {resolvedSandboxConfig} from '../../../../lib/server/sandbox/settings.ts';
      import {SandboxStore} from '../../../../lib/server/sandbox/store.ts';
      const id = randomUUID();
      export async function POST() {
        const store = await SandboxStore.open();
        const {fingerprint} = await resolvedSandboxConfig();
        const {row} = await store.reserve({ownerId: 'local', id, workspaceId: 'preview', fingerprint, maxActive: 5, maxActiveTotal: 5, profile: 'code'});
        await store.transition(row, ['creating'], 'running', 'stand-in');
        await store.restoreState(row, null, true);
        return Response.json(issuePreviewGrant({ownerId: 'local', environmentId: id, port: 8000, epoch: 0}));
      }
      export async function DELETE() {
        const store = await SandboxStore.open();
        await store.revokePreviews(await store.get('local', id));
        return new Response('ok');
      }`,
    );
    fs.writeFileSync(join(web, 'package.json'), '{"name":"local-web","private":true}');
    fs.writeFileSync(
      join(web, 'next.config.js'),
      "module.exports={serverExternalPackages:['@napi-rs/canvas'],turbopack:{root:require('node:path').dirname(__dirname)}}",
    );
    // Do not discover the outer checkout's instrumentation or preview workers.
    fs.writeFileSync(join(web, 'instrumentation.js'), INSTRUMENTATION);
  });

  afterEach(async () => {
    for (const child of managers) {
      const exited = once(child, 'exit');
      if (child.connected) child.disconnect();
      await exited;
    }
  }, 45000);
  afterAll(async () => {
    if (fs.existsSync(pidFile())) {
      const server = await openInstance({ home, bin, owner: 'local' });
      await server.stop();
    }
    remove(web);
    remove(home);
  }, 30000);

  async function launch(mode = 'open', port?: number, shutdown = 30000) {
    if (!port) {
      const reserved = await reserve();
      port = reserved.port;
      reserved.close();
    }
    const child = fork(
      'tests/launcher/supervise.ts',
      [home, bin, web, String(port), mode, String(shutdown)],
      {
        execArgv: ['--import', 'tsx'],
        silent: true,
        env: {
          ...process.env,
          PGHOST: 'invalid.example',
          PGPORT: '1',
          TEST_APP_ENV: JSON.stringify({
            OPENMAIC_SANDBOX_PROVIDER: 'e2b-compatible',
            OPENMAIC_SANDBOX_CONNECTION_ID: 'stand-in',
            OPENMAIC_SANDBOX_API_KEY: 'stand-in',
            OPENMAIC_SANDBOX_TEMPLATE: 'stand-in',
          }),
        },
      },
    );
    managers.add(child);
    let output = '';
    child.stderr!.on('data', (chunk) => {
      output += chunk;
    });
    child.stdout!.on('data', (chunk) => {
      output += chunk;
    });
    let result: Ready | undefined;
    child.on('message', (info: Ready) => {
      result = info;
    });
    const exit = once(child, 'exit').then(([code]) => {
      managers.delete(child);
      return { code, output, result };
    });
    const ready = async () => {
      await vi.waitFor(
        () => {
          if (!result && managers.has(child)) throw new Error('Waiting for startup');
        },
        { timeout: 80000, interval: 100 },
      );
      if (!result) throw new Error(output);
      return result;
    };
    return { child, exit, ready };
  }

  async function mutate(sql: string) {
    const instance = await openInstance({ home, bin, owner: 'local' });
    const db = new Client({ connectionString: instance.databaseUrl });
    try {
      await db.connect();
      await db.query(sql);
    } finally {
      await db.end();
      await instance.stop();
    }
  }

  it('starts after all migrations, forwards as the owner and drains once on repeated signals', async () => {
    const manager = await launch('create');
    const { url, webUrl, applied, connectionFile } = await manager.ready();
    expect(applied).toBe(APP_SCHEMA_STORES.reduce((n, set) => n + set.migrations.length, 0));
    expect((await fetch(url + '/v1/capabilities')).status).toBe(401);
    const result = await fetch(webUrl + '/api/v1/capabilities');
    expect(await result.json()).toMatchObject({
      principal: { ownerId: 'local', channel: 'service' },
    });
    expect(fs.existsSync(connectionFile)).toBe(true);
    expect((await fetch(webUrl + '/api/storage')).ok).toBe(true);
    expect(fs.readFileSync(file('instance/app-data/marker'), 'utf8')).toBe('managed');
    expect(fs.existsSync(join(web, 'data/marker'))).toBe(false);
    interrupt(manager.child, 'SIGINT');
    interrupt(manager.child, 'SIGTERM');
    const stopped = await manager.exit;
    expect(stopped.code, stopped.output).toBe(0);
    for (const path of [connectionFile, pidFile(), file('processes')])
      expect(fs.existsSync(path)).toBe(false);
  });

  it('never launches the Runtime or Next when the ledger is incompatible', async () => {
    await mutate(
      "INSERT INTO openmaic_schema_migrations VALUES('future',1,'future','secret-checksum',now())",
    );
    const stopped = await (await launch()).exit;
    expect(stopped).toMatchObject({ code: 1, result: undefined });
    expect(stopped.output).toContain('Unknown migration store');
    expect(stopped.output).not.toContain('secret-checksum');
    expect(fs.existsSync(pidFile())).toBe(false);
    await mutate("DELETE FROM openmaic_schema_migrations WHERE store='future'");
  });

  // Choose a web port below the occupied port so the preview offset is always positive.
  it.each([
    ['Web', 0],
    ['Preview', 201],
  ])(
    'does not accept another listener on the %s port and rolls back every service',
    async (name, offset) => {
      const occupied = await reserve();
      try {
        const stopped = await (await launch('open', occupied.port - offset)).exit;
        expect(stopped).toMatchObject({ code: 1, result: undefined });
        expect(stopped.output).toContain(`${name} port ${occupied.port} is occupied`);
        for (const path of [file('connection.json'), pidFile(), file('processes')])
          expect(fs.existsSync(path)).toBe(false);
      } finally {
        occupied.close();
      }
    },
  );

  it('serves previews on their own loopback origin, revokes them and stops with the gateway', async () => {
    const manager = await launch();
    const { webUrl } = await manager.ready();
    const port = managedPreview({}, Number(new URL(webUrl).port))!.port;
    const grant = await fetch(webUrl + '/api/grants', { method: 'POST' });
    expect(grant.status).toBe(200);
    const url = new URL((await grant.json()).url);
    expect(url.origin).toMatch(new RegExp(`^http://[0-9a-f-]{36}\\.localhost:${port}$`));
    const visit = (path: string, body?: string, cookie = '') =>
      new Promise<{ status?: number; cookies: string[] }>((resolve, reject) => {
        const req = request(
          {
            host,
            port,
            path,
            method: body ? 'POST' : 'GET',
            headers: {
              host: url.host,
              origin: url.origin,
              cookie,
              'content-type': 'application/json',
            },
          },
          (res) => {
            res.resume();
            resolve({ status: res.statusCode, cookies: res.headers['set-cookie'] ?? [] });
          },
        );
        req.once('error', reject);
        req.end(body);
      });
    const authorize = () =>
      visit('/__openmaic_authorize', JSON.stringify({ ticket: url.hash.slice(1) }));
    expect((await visit('/')).status).toBe(403);
    const authorized = await authorize();
    expect(authorized.status).toBe(200);
    const cookie = authorized.cookies.at(-1)!.split(';')[0];
    // Authorized, but the stand-in sandbox has no application to answer.
    expect((await visit('/', undefined, cookie)).status).toBe(502);
    expect((await fetch(webUrl + '/api/grants', { method: 'DELETE' })).ok).toBe(true);
    expect((await visit('/', undefined, cookie)).status).toBe(403);
    expect((await authorize()).status).toBe(403);

    const gateway = records().find((f) => f.startsWith(`port-${port}-`))!;
    process.kill(Number(gateway.split('-')[2]), 'SIGKILL');
    const stopped = await manager.exit;
    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain('preview gateway exited');
    for (const path of [file('connection.json'), pidFile(), file('processes')])
      expect(fs.existsSync(path)).toBe(false);
  });

  it('does not announce readiness for a listening web server that cannot forward', async () => {
    const front = join(web, 'instrumentation.js');
    fs.writeFileSync(
      front,
      `export async function register() {
        if (process.env.NEXT_RUNTIME !== 'nodejs') return;
        const { setWebFront } = await import('../launcher/web-front.mjs');
        setWebFront(async (req, res) => void res.writeHead(503).end());
      }`,
    );
    try {
      const stopped = await (await launch()).exit;
      expect(stopped.output).toContain('HTTP 503');
      expect(stopped.result).toBeUndefined();
      expect(fs.existsSync(pidFile())).toBe(false);
    } finally {
      fs.writeFileSync(front, INSTRUMENTATION);
    }
  });

  it('exits even when the dev CLI is killed without forwarding a signal to its server', async () => {
    const manager = await launch();
    const info = await manager.ready();
    const webPort = Number(new URL(info.webUrl).port);
    const listener = (port: number) =>
      Number(
        records()
          .find((f) => f.startsWith('port-' + port + '-'))
          ?.split('-')[2],
      );
    const worker = listener(webPort);
    const gateway = listener(managedPreview({}, webPort)!.port);
    expect(worker).toBeGreaterThan(1);
    const cli = services().filter((pid) => ![worker, gateway, info.pid].includes(pid));
    expect(cli).toHaveLength(1);
    process.kill(cli[0], 'SIGKILL');
    const stopped = await manager.exit;
    expect(stopped.output).toContain('web exited');
    expect(gone(worker) && gone(gateway)).toBe(true);
    expect(fs.existsSync(pidFile())).toBe(false);
  });

  it('closes the dev server grandchild and Runtime on manager death, then takes a new address', async () => {
    const first = await launch();
    const info = await first.ready();
    expect(info.applied).toBe(0);
    const old = address(home);
    const pids = services();
    expect(pids).toHaveLength(4);
    expect(pids.some(gone)).toBe(false);
    first.child.kill('SIGKILL');
    await first.exit;
    await vi.waitFor(() => expect(pids.every(gone)).toBe(true), { timeout: 40000 });
    await expect(fetch(info.webUrl + '/api/v1/capabilities')).rejects.toThrow();
    expect(fs.existsSync(pidFile())).toBe(true);
    const next = await launch();
    expect((await next.ready()).applied).toBe(0);
    expect(address(home)).not.toEqual(old);
    interrupt(next.child, 'SIGTERM');
    expect((await next.exit).code).toBe(0);
  });

  if (onWindows)
    it('blocks restart only for a recorded process that is still ours', async () => {
      fs.mkdirSync(file('processes'));
      fs.writeFileSync(file('processes/pid-' + process.pid), '');
      const refused = await (await launch('open', undefined, 200)).exit;
      expect(refused.output).toContain(`Previous service PID ${process.pid} `);
      expect(fs.existsSync(pidFile())).toBe(false);
      // Number 4 is always the system itself, and the other one is not Node.
      const other = spawn('ping', ['-n', '120', host], { stdio: 'ignore' });
      try {
        fs.unlinkSync(file('processes/pid-' + process.pid));
        for (const pid of [4, other.pid]) fs.writeFileSync(file('processes/pid-' + pid), '');
        const next = await launch();
        await next.ready();
        interrupt(next.child, 'SIGTERM');
        expect((await next.exit).code).toBe(0);
        expect(other.exitCode).toBeNull();
      } finally {
        other.kill();
      }
    });

  // Windows cannot suspend a process.
  if (!onWindows)
    it('blocks restart while a stalled Runtime survives, without signalling it or replacing PG', async () => {
      const manager = await launch();
      const { pid } = await manager.ready();
      const previous = fs.readFileSync(pidFile(), 'utf8');
      process.kill(pid, 'SIGSTOP');
      try {
        manager.child.kill('SIGKILL');
        await manager.exit;
        const refused = await (await launch('open', undefined, 200)).exit;
        expect(refused.output).toContain('Previous service PID');
        expect(refused.result).toBeUndefined();
        expect(fs.readFileSync(pidFile(), 'utf8')).toBe(previous);
        expect(gone(pid)).toBe(false);
      } finally {
        process.kill(pid, 'SIGCONT');
      }
      await vi.waitFor(() => expect(gone(pid)).toBe(true), { timeout: 30000 });
    });
});
