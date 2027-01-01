/**
 * Removes local files that `next build` copied into `.next/standalone`.
 * `pnpm build` runs it after `next build`; when it fails, the build fails.
 *
 * Turbopack also traces files whose names only look like ones the server opens
 * at run time, and `outputFileTracingExcludes` does not apply to the trace of
 * `instrumentation.ts`. The names below never belong in a build, whatever
 * traced them. `dist` is one of them: it has the Runtime builds, which are
 * started from where `scripts/build-runtime.mjs` writes them.
 *
 * `next build` empties `.next/standalone` before it copies, so what is there
 * now came from this build, or was written since. Only the first is removed:
 * a file or link goes when the project has one at the same path. Links are
 * removed themselves and never followed.
 */
import { lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const OUTPUT = join('.next', 'standalone');
const LOCAL = ['data', 'dist', 'openmaic.yml', '.env.local', '.env.production.local', '.git'];

const entryAt = (path) => lstatSync(path, { throwIfNoEntry: false });

/** Removes the copies under `name` and returns how many there were. */
function removeCopies(name, kept) {
  const path = join(OUTPUT, name);
  const entry = entryAt(path);
  if (!entry) return 0;
  if (entry.isDirectory()) {
    let removed = 0;
    for (const child of readdirSync(path)) removed += removeCopies(join(name, child), kept);
    if (readdirSync(path).length === 0) rmdirSync(path);
    return removed;
  }
  if (!entryAt(name)) {
    kept.push(path);
    return 0;
  }
  // `recursive` is what makes Node.js retry while Windows holds a file open.
  rmSync(path, { recursive: true, maxRetries: 5, retryDelay: 100 });
  return 1;
}

for (const name of LOCAL) {
  const kept = [];
  try {
    const removed = removeCopies(name, kept);
    if (removed > 0)
      console.log(`Removed ${join(OUTPUT, name)} (${removed} copied from the project)`);
  } catch (error) {
    console.error(
      `Could not remove ${error.path ?? join(OUTPUT, name)} (${error.code ?? error.message}). ` +
        'Stop the server or other program that uses it, then build again.',
    );
    process.exit(1);
  }
  if (kept.length > 0) {
    console.log(`Kept ${kept.length} not copied from the project: ${kept.slice(0, 5).join(', ')}`);
  }
}
