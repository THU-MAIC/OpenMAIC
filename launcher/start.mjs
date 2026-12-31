/**
 * OpenMAIC with a configured database: the Runtime, then the web server, in a
 * process each. When one of them ends, so does the other, and this one fails;
 * whatever runs it (Docker, a process manager, the user) starts it again.
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { drain, processGroup, WEB_FRONT } from './processes.mjs';
import { loadSettings } from './settings.mjs';

const runtimeEntry = fileURLToPath(new URL('../runtime/run.mjs', import.meta.url));

/**
 * Resolves once both have stopped as asked, and rejects when one ended by itself. Answers
 * false, having started nothing, when `OPENMAIC_RUNTIME_URL` names a Runtime to use.
 * @param {string} webEntry
 * @param {string[]} webArgs
 */
export async function startWithRuntime(webEntry, webArgs = [], dev = false) {
  const settings = loadSettings(process.cwd(), dev);
  const webOptions = [process.env.NODE_OPTIONS, WEB_FRONT].filter(Boolean).join(' ');
  if (settings.OPENMAIC_RUNTIME_URL?.trim()) {
    // The web server is this process, or with `next dev` one it starts.
    process.env.NODE_OPTIONS = webOptions;
    await import('./web-front.mjs');
    return false;
  }
  // In memory only, unless the operator has another service that calls this Runtime.
  const key = settings.OPENMAIC_RUNTIME_SERVICE_KEY?.trim() || randomBytes(32).toString('hex');
  const group = processGroup();
  /** @type {import('node:child_process').StdioOptions} */
  const stdio = ['ignore', 'inherit', 'inherit', 'ipc'];
  try {
    const runtime = group.start('The Runtime', runtimeEntry, [], {
      stdio,
      execArgv: ['--enable-source-maps'],
      env: { ...settings, OPENMAIC_RUNTIME_SERVICE_KEY: key },
    });
    let url = '';
    runtime.once('message', (/** @type {{ url: string }} */ message) => {
      url = message.url;
    });
    await group.wait(() => !!url);
    group.start('The web server', webEntry, webArgs, {
      stdio,
      env: {
        ...process.env,
        NODE_OPTIONS: webOptions,
        OPENMAIC_RUNTIME_URL: url,
        OPENMAIC_RUNTIME_SERVICE_KEY: key,
      },
    });
    await group.stopped();
  } catch (error) {
    if (group.signal.reason !== 'stop') throw error;
  } finally {
    // At the same time, so that a platform's grace period need not hold both. Each limits
    // its own shutdown (lib/server/instrumentation-node.ts).
    await Promise.all(group.children.map((child) => drain(child)));
    group.release();
  }
  return true;
}
