#!/usr/bin/env node
/**
 * Bundle the Runtime process into `dist/runtime/<id>/`, from where
 * `runtime/run.mjs` starts it: about 250 files instead of the 3000 modules it
 * is made of, which take most of a minute to load one by one on Windows.
 *
 * Every build writes a directory of its own and then names it in
 * `dist/runtime/current.json`, in one step. So a Runtime never reads half a
 * build, and one that runs keeps the files it still has to load.
 *
 * A host with extension points of its own passes its entry, which calls
 * `startRuntime({ … })` as `runtime/main.ts` does:
 * `node scripts/build-runtime.mjs host/main.ts`.
 */
import { hash, randomUUID } from 'node:crypto';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUNDLES,
  describeInput,
  INSTALLED,
  isInUse,
  ROOT,
  saveCurrent,
} from '../runtime/bundle.mjs';

/**
 * Packages loaded from node_modules instead. A test in
 * `tests/kernel/build/runtime-build.test.ts` keeps this in step with
 * `serverExternalPackages` in next.config.ts.
 */
export const EXTERNAL_PACKAGES = [
  // Native, or they load a file or module chosen at run time.
  'sharp',
  '@napi-rs/canvas',
  'pg',
  'undici',
  '@aws-sdk/client-s3',
  '@aws-sdk/s3-request-presigner',
  '@aws-sdk/credential-providers',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  // Finds its prompts from where its own file is.
  '@openmaic/generation',
];

/** What decides the result besides the sources and the installed packages. */
const SETTINGS = ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'scripts/build-runtime.mjs'];

/** A build that is this old and unused can go; a younger one may be about to be started. */
const KEEP_MS = 10 * 60_000;

/** `server-only` throws outside of Next's server graph; the Runtime is a server. */
const serverOnly = {
  name: 'server-only',
  setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({
      path: 'server-only',
      namespace: 'empty',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '' }));
  },
};

const WORKER = /new Worker\(/g;
const WORKER_FILE = /new Worker\(\s*join\(process\.cwd\(\), '([^']+\.mjs)'\)/g;

/**
 * Reads this repository's files: notes in `read` what each was at that moment,
 * and points `new Worker(join(process.cwd(), '<file>.mjs'))` at the bundled
 * worker, as Turbopack does.
 */
function sources(read, workers) {
  return {
    name: 'sources',
    setup(builder) {
      builder.onLoad({ filter: /\.([cm]?[jt]sx?|json)$/ }, async ({ path: file }) => {
        const name = path.relative(ROOT, file).replaceAll(path.sep, '/');
        // The installed packages are covered by the lock files.
        if (name.includes('node_modules/')) return undefined;
        const { size, mtimeMs: mtime } = await stat(file);
        let contents = await readFile(file, 'utf8');
        read[name] = { size, mtime, hash: hash('sha256', contents) };
        const started = contents.match(WORKER)?.length ?? 0;
        if (started && name.startsWith('lib/') && name.endsWith('.ts')) {
          let found = 0;
          contents = contents.replace(WORKER_FILE, (call, worker) => {
            found += 1;
            workers.add(worker);
            // The lines stay where they are, for the source map.
            const lines = '\n'.repeat(call.split('\n').length - 1);
            return `new Worker(${lines}new URL('./workers/${path.basename(worker)}', import.meta.url)`;
          });
          if (found !== started) {
            throw new Error(
              `${name} starts a worker the build does not recognize. Write it as ` +
                "new Worker(join(process.cwd(), 'lib/….mjs'), …).",
            );
          }
        }
        return { contents, loader: 'default' };
      });
    },
  };
}

/** Bundle these entries into a directory. Answers what the files it read were. */
export async function bundle(entryPoints, outdir) {
  const { build, stop } = await import('esbuild');
  const read = {};
  const workers = new Set();
  const options = {
    absWorkingDir: ROOT,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    splitting: true,
    outExtension: { '.js': '.mjs' },
    keepNames: true,
    // A stack trace names the source file and line (`--enable-source-maps`).
    sourcemap: true,
    sourcesContent: false,
    logLevel: 'warning',
    external: EXTERNAL_PACKAGES,
    plugins: [serverOnly, sources(read, workers)],
    // CommonJS dependencies inside the bundle use these.
    banner: {
      js: [
        "import { createRequire as __createRequire } from 'node:module';",
        "import { fileURLToPath as __toPath } from 'node:url';",
        'const require = __createRequire(import.meta.url);',
        'const __filename = __toPath(import.meta.url);',
        "const __dirname = __toPath(new URL('.', import.meta.url));",
      ].join(' '),
    },
  };
  try {
    await build({ ...options, entryPoints, outdir });
    await build({
      ...options,
      entryPoints: [...workers],
      entryNames: '[name]',
      outdir: path.join(outdir, 'workers'),
    });
    return read;
  } finally {
    await stop();
  }
}

/** Build the Runtime and make it the one to start. */
export async function buildRuntime(entry = 'runtime/main.ts') {
  const started = Date.now();
  const id = `${started.toString(36)}-${randomUUID().slice(0, 8)}`;
  const directory = path.join(BUNDLES, id);
  try {
    const settings = {};
    for (const file of [...SETTINGS, INSTALLED]) settings[file] = await describeInput(file);
    const read = await bundle({ main: entry, managed: 'launcher/child.ts' }, directory);
    await saveCurrent({ id, entry, inputs: { ...read, ...settings } });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  await removeOld(id);
  return { directory, seconds: (Date.now() - started) / 1000 };
}

async function removeOld(current) {
  for (const entry of await readdir(BUNDLES, { withFileTypes: true })) {
    const directory = path.join(BUNDLES, entry.name);
    if (!entry.isDirectory() || entry.name === current) continue;
    try {
      const { mtimeMs } = await stat(directory);
      if (Date.now() - mtimeMs < KEEP_MS || (await isInUse(directory))) continue;
      await rm(directory, { recursive: true, force: true });
    } catch {
      // Another build removes it as well, or Windows still holds a file: next time.
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { seconds } = await buildRuntime(process.argv[2]);
  console.log(`Built the Runtime in ${seconds.toFixed(1)} s`);
}
