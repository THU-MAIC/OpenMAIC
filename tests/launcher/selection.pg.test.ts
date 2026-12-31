import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { localPaths } from '@/cli/target';
import { openInstance } from '@/launcher/postgres/instance';
import { interrupt, onWindows, remove } from './system';

const bin = process.env.OPENMAIC_TEST_PG_BIN!;
if (!bin && process.env.STORAGE_PG_CONTRACT_REQUIRED === '1')
  throw new Error('Missing OPENMAIC_TEST_PG_BIN');

it.skipIf(!bin)(
  'binds a checkout, discovers the same course from dev and serve, and keeps JSON clean',
  async () => {
    const root = fs.mkdtempSync(join(process.cwd(), '.next-local-'));
    const user = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'local-user-')));
    const paths = localPaths(root, user);
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const port = address.port;
    server.close();
    const url = 'http://127.0.0.1:' + port;
    const env = {
      PATH: process.env.PATH,
      HOME: user,
      USERPROFILE: user, // the same on Windows
      PORT: String(port),
      NEXT_TELEMETRY_DISABLED: '1',
      OPENMAIC_PG_BIN: bin,
    };
    const pidFile = join(paths.home, 'instance/pg/postmaster.pid');
    const running = new Set<ReturnType<typeof spawn>>();
    function command(args: string[], extra: Record<string, string> = {}) {
      const child = spawn(process.execPath, args, {
        env: {
          NODE_ENV: args.includes('dev') ? 'development' : 'production',
          ...env,
          ...extra,
        },
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      running.add(child);
      let stdout = '',
        stderr = '';
      child.stdout!.on('data', (c) => (stdout += c));
      child.stderr!.on('data', (c) => (stderr += c));
      // Node on Windows sends no 'close' after `disconnect`.
      const done = once(child, onWindows ? 'exit' : 'close').then(([code]) => {
        running.delete(child);
        return { code, stdout, stderr };
      });
      async function ready() {
        await vi.waitFor(
          () => {
            if (!stdout.includes(url) && running.has(child))
              throw new Error('Waiting for ' + url + ' ' + stderr);
          },
          { timeout: 100000, interval: 100 },
        );
        if (!stdout.includes(url)) throw new Error(stderr);
        return stdout;
      }
      return { child, done, ready };
    }
    const serve = ['cli/openmaic.mjs', 'serve', '--json'];
    const next = (web: string, ...args: string[]) => ['launcher/next.mjs', web, ...args];
    try {
      // A private CLI checkout, sharing only code with the outer workspace.
      fs.cpSync('cli', join(root, 'cli'), { recursive: true });
      for (const dir of ['launcher', 'runtime'])
        fs.symlinkSync(resolve(dir), join(root, dir), 'junction');
      const profile = join(root, 'app/profile');
      fs.mkdirSync(profile, { recursive: true });
      fs.writeFileSync(
        join(profile, 'route.js'),
        "import { homedir } from 'node:os'; export async function GET() { return new Response(homedir()); }",
      );
      fs.writeFileSync(join(root, 'package.json'), '{"name":"test-site","private":true}');
      fs.writeFileSync(
        join(root, 'next.config.js'),
        "module.exports={serverExternalPackages:['@napi-rs/canvas'],turbopack:{root:require('node:path').dirname(__dirname)}}",
      );
      // The website's own front, without its workers.
      fs.writeFileSync(
        join(root, 'instrumentation.js'),
        [
          'export async function register() {',
          "  if (process.env.NEXT_RUNTIME !== 'nodejs') return;",
          "  const { serveBrowsers } = await import('../lib/server/web-front.ts');",
          '  await serveBrowsers();',
          '}',
        ].join('\n'),
      );
      const missing = await command(serve).done;
      expect(missing).toMatchObject({
        code: 1,
        stdout: '',
        stderr: expect.stringContaining('pnpm build'),
      });
      expect(fs.existsSync(paths.home)).toBe(false);
      const old = await command(serve, { OPENMAIC_DB_PORT: '5432' }).done;
      expect(old).toMatchObject({
        code: 1,
        stdout: '',
        stderr: expect.stringContaining('--init-local'),
      });
      expect(fs.existsSync(paths.home)).toBe(false);
      const custom = join(user, 'custom.json');
      const refused = {
        code: 1,
        stdout: '',
        stderr: expect.stringContaining('Unset OPENMAIC_RUNTIME_CONNECTION_FILE'),
      };
      expect(
        await command([...serve, '--init-local'], { OPENMAIC_RUNTIME_CONNECTION_FILE: custom })
          .done,
      ).toMatchObject(refused);
      fs.writeFileSync(join(root, '.env.local'), 'OPENMAIC_RUNTIME_CONNECTION_FILE=custom.json');
      fs.writeFileSync(join(root, '.env.development.local'), 'OPENMAIC_RUNTIME_CONNECTION_FILE=');
      expect(await command(next('dev', '--init-local')).done).toMatchObject(refused);
      expect(fs.existsSync(paths.home)).toBe(false);
      expect(fs.existsSync(custom)).toBe(false);
      fs.unlinkSync(join(root, '.env.development.local'));
      // What the setup steps ask for: API keys, and no database.
      fs.writeFileSync(join(root, '.env.local'), 'OPENAI_API_KEY=test');
      const dev = command(next('dev'));
      await dev.ready();
      expect(await (await fetch(url + '/profile')).text()).toBe(user);
      const binding = fs.readFileSync(paths.binding, 'utf8');
      if (onWindows) {
        const saved = join(user, 'acl');
        execFileSync('icacls', [paths.home, '/save', saved], { stdio: 'ignore' });
        const acl = fs.readFileSync(saved, 'utf16le');
        // It takes nothing over from its parent: this account, the system and administrators.
        expect(acl).toMatch(/D:P/);
        expect(acl.match(/\(A;/g)).toHaveLength(3);
      }
      const response = await fetch(url + '/api/v1/courses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'checkout-course' },
        body: JSON.stringify({ name: 'My local lesson' }),
      });
      expect(response.status).toBe(202);
      const { resource } = await response.json();
      expect(await command(next('dev')).done).toMatchObject({
        code: 1,
        stderr: expect.stringMatching(
          /already in use.*Ctrl-C.*wait a few seconds.*exit.*start again/,
        ),
      });
      interrupt(dev.child, 'SIGINT');
      expect(await dev.done).toMatchObject({
        code: 0,
        stderr: expect.stringContaining('restore DATABASE_URL'),
      });
      expect(fs.existsSync(pidFile)).toBe(false);
      const mismatch = await command([...serve, '--init-local'], {
        OWNER_SINGLE_USER: 'true',
        OWNER_SINGLE_USER_ID: 'different',
      }).done;
      expect(mismatch).toMatchObject({
        code: 1,
        stdout: '',
        stderr: expect.stringContaining('do not match'),
      });
      expect(fs.existsSync(pidFile)).toBe(false);
      const build = await command([require.resolve('next/dist/bin/next'), 'build']).done;
      expect(build.code, build.stderr).toBe(0);
      const start = command(next('start'));
      await start.ready();
      expect(await (await fetch(url + '/api/v1/courses')).json()).toMatchObject({
        courses: [{ name: 'My local lesson', id: resource.id }],
      });
      // Closing the terminal.
      interrupt(start.child, 'SIGHUP');
      expect((await start.done).code).toBe(0);
      expect(fs.existsSync(pidFile)).toBe(false);
      const production = command(serve);
      const stdout = await production.ready();
      expect(await (await fetch(url + '/profile')).text()).toBe(user);
      const { token, pid, url: runtime } = JSON.parse(fs.readFileSync(paths.connection, 'utf8'));
      expect(JSON.parse(stdout)).toEqual({
        status: 'started',
        url: runtime,
        webUrl: url,
        pid,
        connectionFile: paths.connection,
      });
      const list = await command(['cli/openmaic.mjs', 'courses', 'list', '--json']).done;
      expect(JSON.parse(list.stdout).courses).toMatchObject([
        { name: 'My local lesson', id: resource.id },
      ]);
      expect(fs.readFileSync(paths.binding, 'utf8')).toEqual(binding);
      const conflict = await command(serve, {
        DATABASE_URL: 'postgres://localhost/external',
        OPENMAIC_RUNTIME_CONNECTION_FILE: paths.connection,
      }).done;
      expect(conflict).toMatchObject({
        code: 3,
        stdout: '',
        stderr: expect.stringContaining('different file'),
      });
      production.child.kill('SIGKILL');
      const closed = await production.done;
      expect(binding + closed.stderr + closed.stdout).not.toContain(token);
      if (onWindows) {
        // Its launcher ended with it. The next start finds the server and stops it.
        const open = () => openInstance({ home: paths.home, bin, owner: 'local' });
        const db = await vi.waitFor(open, { timeout: 45000 });
        await db.stop();
      }
      await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(false), { timeout: 45000 });
    } finally {
      // Its own launcher stops when `serve` ends.
      for (const child of running)
        if (child.spawnargs.includes('serve')) child.kill();
        else interrupt(child, 'SIGTERM');
      await Promise.all([...running].map((child) => once(child, 'exit')));
      if (fs.existsSync(pidFile)) {
        const db = await openInstance({ home: paths.home, bin, owner: 'local' });
        await db.stop();
      }
      remove(root);
      remove(user);
    }
  },
  240000,
);
