import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve(process.cwd(), 'scripts/check-standalone-output.mjs');
const projects: string[] = [];

function run(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
}

function write(path: string, contents = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function newProject() {
  const project = mkdtempSync(join(tmpdir(), 'standalone-output-'));
  projects.push(project);
  return project;
}

function check(...files: string[]) {
  const project = newProject();
  expect(run(project, '--plant').status).toBe(0);
  mkdirSync(join(project, '.next/standalone/.next'), { recursive: true });
  for (const file of files) write(join(project, '.next/standalone', file));
  return run(project);
}

afterEach(() => {
  for (const project of projects.splice(0)) rmSync(project, { recursive: true });
});

describe('check-standalone-output', () => {
  it('accepts what Next.js writes', () => {
    expect(check('server.js', 'package.json', '.env', '.env.production').status).toBe(0);
  });

  it.each([
    '.env.local',
    '.gitignore',
    'openmaic.yml',
    'dist',
    'standalone-output-marker.txt',
    'data/standalone-output-marker.txt',
    'data/instance-secret.key',
    'data/classrooms/standalone-output-marker.json',
    'data/usage/standalone-output-marker.jsonl',
    'data/materials/standalone-output-marker/standalone-output-marker.txt',
  ])('names %s', (file) => {
    const result = check('server.js', file);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`- ${file}`);
  });

  it('rejects a directory without a build', () => {
    expect(check().status).toBe(1);
  });

  it('refuses to pass when no markers were planted', () => {
    const project = newProject();
    write(join(project, '.next/standalone/server.js'));
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--plant');
  });

  it('keeps files that were there before and removes the ones it planted', () => {
    const project = newProject();
    const existing = join(project, 'data/instance-secret.key');
    write(existing, 'mine');
    write(join(project, '.next/standalone/server.js'));
    run(project, '--plant');
    expect(readFileSync(existing, 'utf8')).toBe('mine');
    expect(run(project).status).toBe(0);
    expect(readFileSync(existing, 'utf8')).toBe('mine');
    expect(existsSync(join(project, 'standalone-output-marker.txt'))).toBe(false);
    expect(existsSync(join(project, 'data/standalone-output-marker.txt'))).toBe(false);
  });
});
