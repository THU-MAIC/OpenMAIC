/** The website is a Vite build that the Runtime serves: nothing in the repository uses Next.js. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import ts from 'typescript';
import { expect, it } from 'vitest';

const GONE = /^(?:next|@next|eslint-config-next|geist)(?:\/|$)/;

const tracked = execFileSync(
  'git',
  // New files count before they are committed. The documentation site is a workspace of its own.
  ['ls-files', '--cached', '--others', '--exclude-standard', '--', '.', ':!packages/docs'],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
)
  .split('\n')
  .filter((file) => file && existsSync(file));

it('imports nothing of Next.js or Geist anywhere', () => {
  const sources = tracked.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  expect(sources.length).toBeGreaterThan(1000);
  const found = sources.flatMap((file) => {
    const source = readFileSync(file, 'utf8');
    // Parsing every file takes long; only these can have one.
    if (!/['"`](?:@?next|eslint-config-next|geist)(?:\/|['"`])/.test(source)) return [];
    const mocked = [...source.matchAll(/\bvi\.\w+\(\s*['"]([^'"]+)['"]/g)].map(([, name]) => name!);
    return [
      ...ts.preProcessFile(source, true, true).importedFiles.map((i) => i.fileName),
      ...mocked,
    ]
      .filter((name) => GONE.test(name))
      .map((name) => `${file} -> ${name}`);
  });
  expect(found).toEqual([]);
}, 60_000);

it('depends on neither', () => {
  const manifests = tracked.filter((file) => /(?:^|\/)package\.json$/.test(file));
  expect(manifests).toContain('package.json');
  const found = manifests.flatMap((file) => {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(
      (kind) =>
        Object.keys(manifest[kind] ?? {})
          .filter((name) => GONE.test(name))
          .map((name) => `${file} -> ${name}`),
    );
  });
  expect(found).toEqual([]);
});

it.each([
  'app',
  'host/next.ts',
  'instrumentation.ts',
  'launcher/next.mjs',
  'launcher/standalone.mjs',
  'launcher/web-front.mjs',
  'lib/server/web-front.ts',
  'next.config.ts',
])('has no %s', (file) => {
  expect(tracked.filter((name) => name === file || name.startsWith(`${file}/`))).toEqual([]);
});
