import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * The environment with the settings files as this checkout's own Next reads them, including
 * its expansion rules. Leaves `process.env` as it is: Next reads the files again for itself.
 * @param {string} root
 * @param {boolean} dev
 * @param {(...message: unknown[]) => void} [onError]
 * @returns {NodeJS.ProcessEnv}
 */
export function loadSettings(root, dev, onError = console.error) {
  const load = createRequire(require.resolve('next/package.json'));
  const next = load('@next/env');
  // It keeps what it read, and an ordinary `next start` in this process has to read for itself.
  delete load.cache[load.resolve('@next/env')];
  const original = process.env;
  process.env = { ...original, NODE_ENV: dev ? 'development' : 'production' };
  try {
    const log = { info() {}, error: onError };
    const env = { ...next.loadEnvConfig(root, dev, log, true).combinedEnv };
    delete env.__NEXT_PROCESSED_ENV;
    return env;
  } finally {
    process.env = original;
  }
}
