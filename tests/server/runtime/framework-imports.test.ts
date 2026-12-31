/** The server runs without Next: its code and its tests use the standard `Request` and `Response`. */
import { readdirSync, readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

// Joined, so that this file does not name them either.
const MODULES = ['next', '@next'].flatMap((name) => [`${name}/server`, `${name}/headers`]);
/** The root layout reads the request's headers with Next, and this checks what a host gets there. */
const PAGES = new Set(['tests/host/host-metadata.test.ts']);

it.each(['runtime', 'lib', 'tests', 'launcher'])('%s names no request API of Next', (directory) => {
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .map((file) => `${directory}/${file.replaceAll('\\', '/')}`)
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.includes('node_modules'));
  expect(files.length).toBeGreaterThan(5);
  const found = files.filter((file) => {
    if (PAGES.has(file)) return false;
    const source = readFileSync(file, 'utf8');
    return MODULES.some((name) => source.includes(name));
  });
  expect(found).toEqual([]);
});
