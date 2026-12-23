import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { localPaths } from '@/cli/target';
import { resolveBin, selection } from '@/launcher/local';
import { managedPreview } from '@/launcher/supervisor';
import packageJson from '@/package.json';

let user: string;
let root: string;
beforeEach(() => {
  user = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'select-')));
  root = fs.mkdtempSync(join(user, 'checkout-'));
});
afterEach(() => fs.rmSync(user, { recursive: true, force: true }));

// Each selection gets its own Next dotenv cache and home, just like a CLI invocation.
function select(env: Record<string, string | undefined> = {}, web = 'dev') {
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `
    const {configuration}=require('./launcher/local.ts')
    try {
      const result=configuration(process.env.CHECKOUT,process.env.WEB,process.env.HOME)
      console.log(!result?'external':result.trace?'confirm':'create')
    } catch(e) {console.log(e.message)}
  `,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: user,
        CHECKOUT: root,
        WEB: web,
        NODE_ENV: web === 'dev' ? 'development' : 'production',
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
    /sync-interactive-assets.*prepare-code-editor.*build-standalone-player.*launcher\/dev.mjs/,
  );
  expect(packageJson.scripts.start).toBe('next start');
  expect(packageJson.scripts.runtime).not.toContain('launcher');
});

it.each(['.dockerenv', 'run/.containerenv'])(
  'does not select local PostgreSQL in a container (%s)',
  (file) => {
    fs.mkdirSync(join(user, 'run'));
    fs.writeFileSync(join(user, file), '');
    expect(select()).toBe('external');
    expect(select({}, 'start')).toBe('external');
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
  expect(select({}, 'start')).toContain('.env.local');
  expect(select({ DATABASE_URL: '  ' })).toContain('environment');
  fs.writeFileSync(join(root, '.env.local'), 'DATABASE_URL=postgres://localhost/original');
  expect(select({}, 'start')).toBe('external');
});
it('never accepts a production-only database as a new local instance', () => {
  fs.writeFileSync(join(root, '.env.production'), 'DATABASE_URL=postgres://localhost/original');
  expect(select({}, 'start')).toContain('different database settings');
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
])('leaves an explicitly configured deployment on the existing path %#', (env) => {
  expect(select(env)).toBe('external');
});

it('recognizes settings, comments, a custom discovery path and old database port without probing', () => {
  expect(select({ OPENMAIC_DB_PORT: '5512' })).toBe('confirm');
  expect(select({ OPENMAIC_RUNTIME_CONNECTION_FILE: 'elsewhere' })).toBe('confirm');
  fs.writeFileSync(join(root, '.env.local'), '# DATABASE_URL=postgres://secret-value');
  expect(select()).toBe('confirm');
  expect(select({}, 'start')).toBe('confirm');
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
  fs.mkdirSync(join(paths.home, 'initializing'), { recursive: true });
  expect(() => choose(true)).toThrow('do not match');
  expect(fs.readFileSync(key, 'utf8')).toBe('old-key');
  fs.rmSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.binding, '{}', { mode: 0o600 });
  expect(() => choose(true)).toThrow('do not match');
});
it('does not follow an old data link or look for executables in PATH', () => {
  fs.symlinkSync(user, join(root, 'data'));
  expect(() => selection(localPaths(root, user), 'local', false, true)).toThrow('links');
  expect(resolveBin()).toBeUndefined();
  expect(resolveBin('.')).toBeUndefined();
  for (const name of ['postgres', 'initdb', 'pg_ctl'])
    fs.writeFileSync(join(root, name), '', { mode: 0o700 });
  expect(resolveBin(root)).toBe(root);
  fs.chmodSync(join(root, 'initdb'), 0o600);
  expect(resolveBin(root)).toBeUndefined();
});
