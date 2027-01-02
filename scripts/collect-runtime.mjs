#!/usr/bin/env node
/**
 * Copy what `node runtime/run.mjs` needs, the web app included, into a new
 * directory, for an installation without the sources and the development
 * dependencies: `node scripts/collect-runtime.mjs <directory>`, after
 * `pnpm build`. The Docker image is made of it.
 */
import {
  cp,
  glob,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { nodeFileTrace } from '@vercel/nft';

import { BUNDLES, ROOT } from '../runtime/bundle.mjs';
import { EXTERNAL_PACKAGES } from './build-runtime.mjs';

/** Read from the project directory while the Runtime runs. */
const READ_AT_RUN_TIME = [
  'package.json',
  'runtime/run.mjs',
  'runtime/bundle.mjs',
  // The external generation package resolves Markdown relative to its own
  // modules. The file names depend on the prompt and are invisible to the trace.
  'packages/@openmaic/generation/templates',
  'packages/@openmaic/generation/snippets',
  'packages/@openmaic/generation/prompts-pbl',
  'lib/prompts',
  'lib/pbl/v2/prompts',
  'lib/document/local-parser/dist',
  'skills',
  // Read by the server too: the libraries of interactive pages, the offline
  // player and the ComfyUI workflows. The browser's copy is in the web app.
  'public',
  'dist/web',
];

/** sharp's libraries, which the system loads: the trace does not see them. */
const NATIVE_LIBRARIES = 'node_modules/.pnpm/@img+sharp-*/node_modules/@img/sharp-*/lib/**';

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
const native = await Array.fromAsync(glob(NATIVE_LIBRARIES, { cwd: ROOT, withFileTypes: true }));
const fileList = new Set([
  ...[...traced].filter((file) => !file.startsWith(path.join('dist', 'runtime'))),
  ...native
    .filter((file) => file.isFile())
    .map((file) => path.relative(ROOT, path.join(file.parentPath, file.name))),
]);
for (const file of fileList) {
  const from = path.join(ROOT, file);
  const to = path.join(destination, file);
  await mkdir(path.dirname(to), { recursive: true });
  // pnpm links packages to each other: keep the links.
  if (!(await lstat(from)).isSymbolicLink()) await cp(from, to);
  else if (!(await lstat(to).catch(() => null))) await symlink(await readlink(from), to);
}
console.log(`Copied the Runtime and ${fileList.size} files of its packages to ${destination}`);
