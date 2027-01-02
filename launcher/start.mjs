/**
 * `pnpm dev` with a configured database: the Runtime, then Vite's development server, in a
 * process each. When one of them ends, so does the other, and this one fails.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { drain, processGroup } from './processes.mjs';

const require = createRequire(import.meta.url);
const runtimeEntry = fileURLToPath(new URL('../runtime/run.mjs', import.meta.url));

/**
 * Vite's own command and its arguments.
 * @param {{ port: number, hostname?: string }} address
 * @param {NodeJS.ProcessEnv} settings
 */
export function viteCommand({ port, hostname }, settings) {
  // Only this machine, unless a phone or another computer is meant to open it.
  const host = hostname ?? (settings.OPENMAIC_DEV_ORIGINS?.trim() ? '0.0.0.0' : '127.0.0.1');
  return {
    file: join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
    args: ['--host', host, '--port', String(port)],
  };
}

/**
 * Resolves once both have stopped as asked, and rejects when one ended by itself.
 * @param {NodeJS.ProcessEnv} settings
 * @param {{ port: number, hostname?: string }} address
 */
export async function startDevelopment(settings, address) {
  if (settings.OPENMAIC_RUNTIME_ROLE?.trim() === 'worker') {
    throw new Error('OPENMAIC_RUNTIME_ROLE=worker answers no page. Unset it, or use pnpm runtime.');
  }
  const group = processGroup();
  /** @type {import('node:child_process').StdioOptions} */
  const stdio = ['ignore', 'inherit', 'inherit', 'ipc'];
  const vite = viteCommand(address, settings);
  try {
    const runtime = group.start('The Runtime', runtimeEntry, [], {
      stdio,
      env: {
        ...settings,
        // Browsers reach it through Vite.
        OPENMAIC_RUNTIME_HOST: '127.0.0.1',
        OPENMAIC_RUNTIME_PORT: settings.OPENMAIC_RUNTIME_PORT?.trim() || String(address.port + 1),
        OPENMAIC_RUNTIME_PUBLIC: 'false',
      },
    });
    let url = '';
    runtime.once('message', (/** @type {{ url: string }} */ message) => {
      url = message.url;
    });
    await group.wait(() => !!url);
    group.start('The website', vite.file, vite.args, {
      stdio,
      env: { ...process.env, OPENMAIC_DEV_RUNTIME_URL: url },
    });
    await group.stopped();
  } catch (error) {
    if (group.signal.reason !== 'stop') throw error;
  } finally {
    // At the same time. Each limits its own shutdown (lib/server/instrumentation-node.ts).
    await Promise.all(group.children.map((child) => drain(child)));
    group.release();
  }
}
