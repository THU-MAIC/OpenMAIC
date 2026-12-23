import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve(process.cwd(), 'scripts/check-standalone-output.mjs');
const directories: string[] = [];

function check(...files: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'standalone-output-'));
  directories.push(directory);
  mkdirSync(join(directory, '.next'));
  for (const file of files) writeFileSync(join(directory, file), '');
  return spawnSync(process.execPath, [script, directory], { encoding: 'utf8' });
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('check-standalone-output', () => {
  it('accepts what Next.js writes', () => {
    expect(check('server.js', 'package.json', '.env', '.env.production').status).toBe(0);
  });

  it.each(['.env.local', '.gitignore', 'openmaic.yml'])('names %s', (file) => {
    const result = check('server.js', file);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`- ${file}`);
  });

  it('rejects a directory without a build', () => {
    expect(check().status).toBe(1);
  });
});
