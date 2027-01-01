/**
 * `pnpm runtime` and the Docker image's command: the Runtime process, from its
 * build (`./bundle.mjs`). The entry that was built is `runtime/main.ts`, or a
 * host's own.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { currentBundle } from './bundle.mjs';

// An error then names the source file and line.
process.setSourceMapsEnabled(true);

let directory;
try {
  directory = await currentBundle();
} catch (error) {
  // esbuild has printed what it found in the sources.
  console.error(error.errors ? 'The Runtime was not started: its build failed.' : error.message);
  process.exit(1);
}
await import(pathToFileURL(path.join(directory, 'main.mjs')).href);
