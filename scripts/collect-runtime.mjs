#!/usr/bin/env node
/**
 * Copy what `node runtime/run.mjs` needs into a directory, for an installation
 * without the sources and the development dependencies:
 * `node scripts/collect-runtime.mjs <directory>`, after `pnpm build`. The Docker
 * image adds it to Next's standalone output, which has most of the packages.
 */
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { BUNDLES, ROOT } from '../runtime/bundle.mjs';
import { EXTERNAL_PACKAGES } from './build-runtime.mjs';

// The tracer that finds the files of Next's standalone output.
const { nodeFileTrace } = createRequire(import.meta.url)('next/dist/compiled/@vercel/nft');

/** Read from the project directory while the Runtime runs. */
const READ_AT_RUN_TIME = [
  'package.json',
  'runtime/run.mjs',
  'runtime/bundle.mjs',
  'launcher/standalone.mjs',
  'launcher/start.mjs',
  'launcher/processes.mjs',
  'launcher/lifetime.mjs',
  'launcher/settings.mjs',
  'launcher/web-front.mjs',
  'lib/prompts',
  'lib/pbl/v2/prompts',
  'lib/document/local-parser/dist',
  'skills',
];

const destination = process.argv[2];
if (!destination) throw new Error('Usage: node scripts/collect-runtime.mjs <directory>');

const { id } = JSON.parse(await readFile(path.join(BUNDLES, 'current.json'), 'utf8'));
const copy = (file) =>
  cp(path.join(ROOT, file), path.join(destination, file), {
    recursive: true,
    verbatimSymlinks: true,
  });
for (const file of [...READ_AT_RUN_TIME, 'dist/runtime/current.json', `dist/runtime/${id}`]) {
  await copy(file);
}

// Everything the build imports, and the packages it names only at run time.
const build = path.join(BUNDLES, id);
const entry = path.join(BUNDLES, 'packages.mjs');
await writeFile(entry, EXTERNAL_PACKAGES.map((name) => `import '${name}';\n`).join(''));
const chunks = (await readdir(build, { recursive: true }))
  .filter((file) => file.endsWith('.mjs'))
  .map((file) => path.join(build, file));
const { fileList: traced } = await nodeFileTrace([entry, ...chunks], {
  base: ROOT,
  conditions: ['node', 'import'],
});
await rm(entry);
const fileList = [...traced].filter((file) => !file.startsWith(path.join('dist', 'runtime')));
for (const file of fileList) {
  const from = path.join(ROOT, file);
  const to = path.join(destination, file);
  await mkdir(path.dirname(to), { recursive: true });
  // pnpm links packages to each other: keep the links.
  if (!(await lstat(from)).isSymbolicLink()) await cp(from, to);
  else if (!(await lstat(to).catch(() => null))) await symlink(await readlink(from), to);
}
console.log(`Copied the Runtime and ${fileList.length} files of its packages to ${destination}`);
