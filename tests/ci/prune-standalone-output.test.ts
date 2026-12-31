import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(process.cwd(), 'scripts/prune-standalone-output.mjs');
let base: string;
let project: string;

const at = (path: string) => join(project, path);
const inOutput = (path: string) => join(project, '.next/standalone', path);
const run = () => spawnSync(process.execPath, [script], { cwd: project, encoding: 'utf8' });

function write(path: string, contents = 'x') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

/** A file of the project and the copy `next build` made of it. */
function copied(path: string) {
  write(at(path));
  write(inOutput(path));
}

const linkDirectory = (target: string, path: string) =>
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'standalone-prune-'));
  project = join(base, 'project');
  write(inOutput('server.js'));
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('prune-standalone-output', () => {
  it('removes the copies, keeps the originals and says what it removed', () => {
    const names = ['openmaic.yml', '.env.local', '.env.production.local', '.git/HEAD'];
    for (const name of [...names, 'data/a.txt', 'data/materials/m/original.pdf']) copied(name);
    const result = run();
    expect(result.status).toBe(0);
    for (const name of [...names, 'data', '.git']) {
      expect(existsSync(inOutput(name)), name).toBe(false);
      expect(existsSync(at(name)), name).toBe(true);
    }
    expect(result.stdout.trim().split('\n')).toHaveLength(5);
    expect(result.stdout).toContain(`Removed ${join('.next', 'standalone', 'data')} (2 `);
  });

  it('removes the Runtime builds and keeps other directories named dist', () => {
    const parser = 'lib/document/local-parser/dist/process.mjs';
    for (const name of ['dist/runtime/current.json', 'dist/runtime/a1/main.mjs', parser]) {
      copied(name);
    }
    const result = run();
    expect(result.status).toBe(0);
    expect(existsSync(inOutput('dist'))).toBe(false);
    expect(existsSync(at('dist/runtime/a1/main.mjs'))).toBe(true);
    expect(existsSync(inOutput(parser))).toBe(true);
  });

  it('touches only the listed names, and only at the top level', () => {
    for (const name of ['.env', '.env.production', 'package.json', 'lib/data/table.json']) {
      copied(name);
    }
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    for (const name of ['server.js', '.env', '.env.production', 'package.json']) {
      expect(existsSync(inOutput(name)), name).toBe(true);
    }
    expect(existsSync(inOutput('lib/data/table.json'))).toBe(true);
  });

  it('keeps data the project does not have', () => {
    copied('data/copied.txt');
    write(inOutput('data/usage/real.jsonl'), 'real');
    const result = run();
    expect(result.status).toBe(0);
    expect(existsSync(inOutput('data/copied.txt'))).toBe(false);
    expect(readFileSync(inOutput('data/usage/real.jsonl'), 'utf8')).toBe('real');
    expect(result.stdout).toContain('Kept 1 ');
  });

  it('removes a copied link without following it', () => {
    write(join(base, 'elsewhere/real.txt'), 'real');
    linkDirectory(join(base, 'elsewhere'), at('data'));
    linkDirectory(join(base, 'elsewhere'), inOutput('data'));
    expect(run().status).toBe(0);
    expect(lstatSync(inOutput('data'), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(base, 'elsewhere/real.txt'), 'utf8')).toBe('real');
  });

  it('does not follow a link inside a copied directory', () => {
    write(join(base, 'elsewhere/real.txt'), 'real');
    copied('data/a.txt');
    linkDirectory(join(base, 'elsewhere'), at('data/linked'));
    linkDirectory(join(base, 'elsewhere'), inOutput('data/linked'));
    expect(run().status).toBe(0);
    expect(existsSync(inOutput('data'))).toBe(false);
    expect(readFileSync(join(base, 'elsewhere/real.txt'), 'utf8')).toBe('real');
  });

  it('keeps a link the project does not have, and what it points to', () => {
    write(join(base, 'elsewhere/real.txt'), 'real');
    linkDirectory(join(base, 'elsewhere'), inOutput('data'));
    expect(run().status).toBe(0);
    expect(readFileSync(inOutput('data/real.txt'), 'utf8')).toBe('real');
  });

  it('does nothing without a standalone output', () => {
    rmSync(at('.next'), { recursive: true });
    write(at('data/a.txt'));
    expect(run().status).toBe(0);
    expect(existsSync(at('data/a.txt'))).toBe(true);
  });

  // A directory without write permission stands in for a file in use; root and
  // Windows ignore the mode.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails and names the file when it cannot remove one',
    () => {
      copied('data/a.txt');
      chmodSync(inOutput('data'), 0o500);
      const result = run();
      chmodSync(inOutput('data'), 0o700);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(join('.next', 'standalone', 'data', 'a.txt'));
      expect(result.stderr).toContain('build again');
    },
  );
});
