import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadSettings } from '@/launcher/settings.mjs';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'settings-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
const write = (name: string, ...lines: string[]) =>
  fs.writeFileSync(join(root, name), lines.join('\n'));

it('takes the environment first, then the most specific file', () => {
  vi.stubEnv('TEST_SHELL', 'shell');
  write('.env', 'TEST_SHELL=env', 'TEST_A=env', 'TEST_B=env', 'TEST_C=env', 'TEST_D=env');
  write('.env.production', 'TEST_A=mode', 'TEST_B=mode', 'TEST_C=mode');
  write('.env.local', 'TEST_A=local', 'TEST_B=local');
  write('.env.production.local', 'TEST_A=mode-local');
  write('.env.development', 'TEST_D=development');
  expect(loadSettings(root, false)).toMatchObject({
    NODE_ENV: 'production',
    TEST_SHELL: 'shell',
    TEST_A: 'mode-local',
    TEST_B: 'local',
    TEST_C: 'mode',
    TEST_D: 'env',
  });
  expect(loadSettings(root, true)).toMatchObject({
    NODE_ENV: 'development',
    TEST_A: 'local',
    TEST_D: 'development',
  });
  expect(process.env.TEST_A).toBeUndefined();
});

it('puts in the settings a value names', () => {
  vi.stubEnv('TEST_HOST', 'db.example');
  write(
    '.env.local',
    'TEST_URL=postgres://$TEST_USER:${TEST_PASSWORD}@${TEST_HOST}/${TEST_NAME:-openmaic}',
    'TEST_USER=${TEST_ACCOUNT}',
    'TEST_ACCOUNT=teacher',
    "TEST_PASSWORD='a\\$b'",
    'TEST_SELF=x$TEST_SELF',
    'TEST_NOBODY=[$TEST_UNKNOWN]',
  );
  expect(loadSettings(root, false)).toMatchObject({
    TEST_URL: 'postgres://teacher:a$b@db.example/openmaic',
    TEST_SELF: 'x',
    TEST_NOBODY: '[]',
  });
});

it('reports a file it cannot read, and goes on', () => {
  fs.mkdirSync(join(root, '.env.local'));
  write('.env', 'TEST_A=env');
  const onError = vi.fn();
  expect(loadSettings(root, false, onError).TEST_A).toBe('env');
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]![0]).toContain('.env.local');
});
