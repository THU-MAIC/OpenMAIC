/**
 * Which build of the Runtime to start (`dist/runtime/`, written by
 * `scripts/build-runtime.mjs`), building it first when the sources changed.
 * Plain JavaScript without dependencies: it also runs where only the build is.
 */
import { hash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUNDLES = path.join(ROOT, 'dist/runtime');
/** pnpm's record of the packages it installed. */
export const INSTALLED = 'node_modules/.pnpm/lock.yaml';
const CURRENT = path.join(BUNDLES, 'current.json');

/** Name the build to start, in one step. */
export async function saveCurrent(build) {
  const temporary = `${CURRENT}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(build));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(temporary, CURRENT);
    } catch (error) {
      // Windows refuses while another process has the file open.
      if (attempt === 10) {
        await rm(temporary, { force: true });
        throw error;
      }
      await delay(20 * attempt);
    }
  }
}

/**
 * Size, time and content of a file of this checkout, or null when there is
 * none. Not read again while it has the size and time that are `known`.
 */
export async function describeInput(file, known) {
  try {
    const { size, mtimeMs: mtime } = await stat(path.join(ROOT, file));
    if (known && known.size === size && known.mtime === mtime) return known;
    return { size, mtime, hash: hash('sha256', await readFile(path.join(ROOT, file))) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readCurrent() {
  try {
    const current = JSON.parse(await readFile(CURRENT, 'utf8'));
    return existsSync(path.join(BUNDLES, current.id, 'main.mjs')) ? current : null;
  } catch {
    return null;
  }
}

/** The files that are not what the build read. */
async function changedInputs(build) {
  const inputs = {};
  await Promise.all(
    Object.entries(build.inputs).map(async ([file, known]) => {
      inputs[file] = await describeInput(file, known);
    }),
  );
  const files = Object.keys(inputs);
  const changed = files.filter((file) => inputs[file]?.hash !== build.inputs[file]?.hash);
  // Same content with new times, as after switching branches back and forth:
  // remember them, so that the next start need not read the files again.
  if (!changed.length && files.some((file) => inputs[file] !== build.inputs[file])) {
    await saveCurrent({ ...build, inputs }).catch(() => {});
  }
  return changed;
}

async function hasEsbuild() {
  try {
    await import('esbuild');
    return true;
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return false;
    throw error;
  }
}

const marker = (pid) => `used-by-${pid}`;

/** Whether a process that started this build may still load files of it. */
export async function isInUse(directory) {
  for (const name of await readdir(directory)) {
    const pid = Number(/^used-by-(\d+)$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'EPERM') return true;
    }
  }
  return false;
}

/** The directory of the build to start. Builds it when it is missing or older than the sources. */
export async function currentBundle() {
  const current = await readCurrent();
  const changed = current ? await changedInputs(current) : [];
  let directory = current && path.join(BUNDLES, current.id);
  if (!current || changed.length) {
    const entry = current?.entry ?? 'runtime/main.ts';
    const hasSources = existsSync(path.join(ROOT, entry));
    if (hasSources && (await hasEsbuild())) {
      console.error(`Building the Runtime (${current ? 'the sources changed' : 'first start'})…`);
      const { buildRuntime } = await import('../scripts/build-runtime.mjs');
      ({ directory } = await buildRuntime(entry));
    } else if (!current) {
      throw new Error(
        hasSources
          ? 'The Runtime is not built, and esbuild is not installed. Run `pnpm install` with the ' +
              'development dependencies, then `pnpm build:runtime`.'
          : `The Runtime is not built: ${BUNDLES} has no build. Run \`pnpm build:runtime\` in a ` +
              'checkout of the sources and copy its dist/runtime here.',
      );
    } else if (hasSources && changed.some((file) => file !== INSTALLED)) {
      console.error(
        'The sources are newer than the built Runtime, which starts anyway: esbuild is not installed. ' +
          'To update it, install the development dependencies and run `pnpm build:runtime`.',
      );
    }
  }
  await writeFile(path.join(directory, marker(process.pid)), '').catch(() => {});
  return directory;
}
