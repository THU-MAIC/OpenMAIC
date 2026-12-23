import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localPaths } from '@/cli/target';
import { clearDiscovery, resolveBin, selection } from '@/launcher/local';
import { platform } from '@/launcher/postgres/platform';
import { managedPreview } from '@/launcher/supervisor';
import packageJson from '@/package.json';
import { onWindows } from './system';

// Every selection starts a process.
vi.setConfig({ testTimeout: 30_000 });

let user: string;
let root: string;
beforeEach(() => {
  user = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'select-')));
  root = fs.mkdtempSync(join(user, 'checkout-'));
});
afterEach(() => fs.rmSync(user, { recursive: true, force: true }));

// Each selection gets its own Next dotenv cache and home, just like a CLI invocation.
function select(env: Record<string, string | undefined> = {}, command = 'dev') {
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `
    const {configuration}=require('./launcher/local.ts')
    try {
      const result=configuration(process.env.CHECKOUT,process.env.COMMAND,process.env.HOME)
      console.log(!result?'external':result.trace?'confirm':'create')
    } catch(e) {console.log(e.message)}
  `,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: user,
        CHECKOUT: root,
        COMMAND: command,
        NODE_ENV: command === 'dev' ? 'development' : 'production',
        ...env,
      },
      encoding: 'utf8',
    },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr + child.stdout).not.toContain('secret-value');
  expect(fs.existsSync(join(user, '.openmaic'))).toBe(false);
  return child.stdout.trim();
}
it('leaves an untouched checkout eligible and ignores tracked examples', () => {
  for (const file of ['.env.example', 'docker-compose.db.yml', 'README.md'])
    fs.writeFileSync(join(root, file), '# DATABASE_URL=old');
  expect(select()).toBe('create');
  expect(selection(localPaths(root, user), 'local', false, false)).toBe('create');
  expect(packageJson.scripts.dev).toMatch(
    /sync-interactive-assets.*prepare-code-editor.*build-standalone-player.*launcher\/next.mjs dev/,
  );
  expect(packageJson.scripts.start).toBe('node launcher/next.mjs start');
  expect(packageJson.scripts.runtime).not.toContain('launcher');
});

it.each(['.dockerenv', 'run/.containerenv'])(
  'does not select local PostgreSQL in a container (%s)',
  (file) => {
    fs.mkdirSync(join(user, 'run'));
    fs.writeFileSync(join(user, file), '');
    expect(select()).toBe('external');
    for (const command of ['start', 'serve']) expect(select({}, command)).toBe('external');
  },
);

it('uses the shell first and respects Next development overrides and expansion', () => {
  fs.writeFileSync(join(root, '.env.local'), 'DATABASE_URL=secret-value');
  fs.writeFileSync(
    join(root, '.env.development.local'),
    'DATABASE_URL=postgres://$HOST_FOR_TEST/openmaic',
  );
  expect(select({ HOST_FOR_TEST: 'localhost' })).toBe('external');
  expect(select({ DATABASE_URL: 'postgresql://localhost/test' }, 'start')).toBe('external');
  // What the URL says is for the application to judge, as before.
  for (const command of ['start', 'serve']) expect(select({}, command)).toBe('external');
  expect(select({ DATABASE_URL: '  ' })).toContain('blank in the environment');
  fs.writeFileSync(join(root, '.env.local'), 'DATABASE_URL=postgres://localhost/original');
  expect(select({}, 'start')).toBe('external');
});
it('leaves the settings files to Next when a database is configured in them', () => {
  fs.writeFileSync(join(root, '.env.local'), 'DATABASE_URL=postgres://localhost/own\nEXTRA=1');
  // As `pnpm start` does: Next reads them in the process that looked at them first.
  // Nothing of the bundled database is loaded for it: Windows has no /tmp.
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `
    const fs=require('node:fs')
    const {realpathSync}=fs
    fs.realpathSync=(path,...rest)=>{
      if(path==='/tmp') throw new Error('no /tmp')
      return realpathSync(path,...rest)
    }
    const {configuration}=require('./launcher/local.ts')
    if(configuration(process.env.CHECKOUT,'start',process.env.HOME)) throw new Error('managed')
    require(require.resolve('@next/env',{paths:[require.resolve('next')]})).loadEnvConfig(process.env.CHECKOUT,false)
    console.log(process.env.DATABASE_URL,process.env.EXTRA)
  `,
    ],
    {
      env: { PATH: process.env.PATH, HOME: user, CHECKOUT: root, NODE_ENV: 'production' },
      encoding: 'utf8',
    },
  );
  expect(child.stdout.trim(), child.stderr).toBe('postgres://localhost/own 1');
});
it('never takes a production-only database for a missing one', () => {
  fs.writeFileSync(join(root, '.env.production'), 'DATABASE_URL=postgres://localhost/original');
  expect(select({}, 'start')).toBe('external');
  expect(select({}, 'serve')).toContain('different database settings');
  fs.mkdirSync(join(root, '.env.local'));
  expect(select()).toContain('.env.local');
});

it.each([
  { OPENMAIC_RUNTIME_MODE: 'external' },
  { OPENMAIC_RUNTIME_URL: 'http://127.0.0.1:4000' },
  { PERSISTENCE_SHARED_OWNER_ID: 'team' },
  { OWNER_SINGLE_USER: 'false' },
  { OWNER_SINGLE_USER_ID: 'team' },
  { ACCESS_CODE: 'secret-value' },
  { KUBERNETES_SERVICE_HOST: '10.0.0.1' },
])('leaves an explicitly configured deployment on the existing path %#', (env) => {
  expect(select(env)).toBe('external');
});

it('starts for a checkout that only has the API keys of the setup steps', () => {
  const example = '# DATABASE_URL=postgres://localhost/example\n';
  fs.writeFileSync(join(root, '.env.example'), example);
  fs.writeFileSync(join(root, '.env.local'), example + 'OPENAI_API_KEY=secret-value');
  for (const command of ['dev', 'start', 'serve']) expect(select({}, command)).toBe('create');
});

it('recognizes a database URL in a comment, a custom discovery path and the old port without probing', () => {
  expect(select({ OPENMAIC_DB_PORT: '5512' })).toBe('confirm');
  expect(select({ OPENMAIC_RUNTIME_CONNECTION_FILE: 'elsewhere' })).toBe('confirm');
  fs.writeFileSync(join(root, '.env.local'), '# DATABASE_URL=postgres://secret-value');
  for (const command of ['dev', 'start', 'serve']) expect(select({}, command)).toBe('confirm');
});

it('leaves an operator preview gateway alone and otherwise picks a port beside the web port', () => {
  for (const name of ['OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'OPENMAIC_PREVIEW_GATEWAY_KEY'])
    expect(managedPreview({ [name]: 'configured' }, 3000)).toBeUndefined();
  expect(managedPreview({}, 3000)).toMatchObject({
    port: 3201,
    settings: { OPENMAIC_SANDBOX_PREVIEW_ORIGIN: 'http://{id}.localhost:3201' },
  });
  expect(managedPreview({}, 65535)?.port).toBe(65334);
  expect(managedPreview({ OPENMAIC_PREVIEW_LISTEN_PORT: '4100' }, 3000)?.port).toBe(4100);
  for (const port of ['3000', '0', '70000', 'x'])
    expect(() => managedPreview({ OPENMAIC_PREVIEW_LISTEN_PORT: port }, 3000)).toThrow('free port');
});

it('preserves old data and lets an explicit choice bypass only the first-use prompt', () => {
  const paths = localPaths(root, user);
  const choose = (init = false) => selection(paths, 'local', false, init);
  fs.mkdirSync(dirname(paths.binding), { recursive: true });
  expect(() => choose()).toThrow('--init-local');
  const key = join(root, 'data/instance-secret.key');
  fs.writeFileSync(key, 'old-key');
  expect(choose(true)).toBe('create');
  // A first start that failed, or is under way: the instance lock tells.
  fs.mkdirSync(join(paths.home, 'initializing'), { recursive: true });
  fs.writeFileSync(join(paths.home, 'manager.lock'), '');
  expect(choose(true)).toBe('create');
  fs.mkdirSync(join(paths.home, 'instance'));
  expect(() => choose(true)).toThrow('do not match');
  expect(fs.readFileSync(key, 'utf8')).toBe('old-key');
  fs.rmSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.binding, '{}', { mode: 0o600 });
  expect(() => choose(true)).toThrow('do not match');
});
it('clears the connection file of a crashed Runtime, never that of one still running', () => {
  const file = join(root, 'connection.json');
  const write = (pid: number) =>
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, url: 'http://127.0.0.1:1', token: 'secret-value', pid }),
      { mode: 0o600 },
    );
  clearDiscovery(file);
  write(process.pid);
  expect(() => clearDiscovery(file)).toThrow('Stop it first');
  // Nothing tells whose file this is.
  for (const pid of [0, -1, 1.5]) {
    write(pid);
    expect(() => clearDiscovery(file)).toThrow('Stop it first');
  }
  fs.writeFileSync(file, 'secret-value');
  expect(() => clearDiscovery(file)).toThrow(/^(?!.*secret-value)/);
  expect(fs.existsSync(file)).toBe(true);
  write(spawnSync(process.execPath, ['-e', '']).pid);
  clearDiscovery(file);
  expect(fs.existsSync(file)).toBe(false);
});

it('does not follow an old data link or look for executables in PATH', () => {
  fs.symlinkSync(user, join(root, 'data'));
  expect(() => selection(localPaths(root, user), 'local', false, true)).toThrow('links');
  expect(resolveBin()).toBeUndefined();
  expect(resolveBin('.')).toBeUndefined();
  for (const name of ['postgres', 'initdb', 'pg_ctl'])
    fs.writeFileSync(join(root, platform.program(name)), '', { mode: 0o700 });
  expect(resolveBin(root)).toBe(root);
  const initdb = join(root, platform.program('initdb'));
  if (onWindows) fs.rmSync(initdb);
  else fs.chmodSync(initdb, 0o600);
  expect(resolveBin(root)).toBeUndefined();
});
