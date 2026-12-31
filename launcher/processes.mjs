/**
 * The processes a launcher runs together: a signal, or the end of one of them,
 * stops them all. Plain JavaScript, because the Docker image runs it as well.
 */
import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const preload = new URL('./lifetime.mjs', import.meta.url).href;
/** `NODE_OPTIONS` of the web server's process. See `web-front.mjs`. */
export const WEB_FRONT = '--import=' + new URL('./web-front.mjs', import.meta.url).href;
const STOP = ['SIGINT', 'SIGTERM', 'SIGHUP', 'disconnect'];
/**
 * On macOS and Linux, Ctrl-C then only reaches the launcher. On Windows a process shares the
 * launcher's console, and Ctrl-C, because it writes its log there: a detached one has no
 * console, so its children would open windows.
 */
const background = process.platform === 'win32' ? { windowsHide: true } : { detached: true };

export function processGroup() {
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  const abort = new AbortController();
  const { signal } = abort;
  const stop = () => abort.abort('stop');
  /** @param {string} reason */
  const fail = (reason) => abort.abort(new Error(reason));
  for (const event of STOP) process.on(event, stop);

  return {
    children,
    /** Aborted with `'stop'` when asked to stop, otherwise with the error. */
    signal,
    fail,
    /** @param {() => boolean} test */
    async wait(test) {
      while (!test()) {
        signal.throwIfAborted();
        await delay(50);
      }
      signal.throwIfAborted();
    },
    /** Settles, by throwing the reason, once the processes have to stop. */
    async stopped() {
      if (!signal.aborted) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      }
      signal.throwIfAborted();
    },
    /**
     * @param {string} name
     * @param {string} file
     * @param {string[]} args
     * @param {import('node:child_process').ForkOptions & { finishes?: boolean }} options
     *   `finishes`: it is expected to end by itself, with 0.
     */
    start(name, file, args, { finishes = false, env, ...options }) {
      signal.throwIfAborted();
      const nodeOptions = [env?.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ');
      const child = fork(file, args, {
        ...background,
        ...options,
        env: { ...env, OPENMAIC_ENTRY: file, NODE_OPTIONS: nodeOptions },
      });
      children.push(child);
      child.on('error', () => fail(`Cannot start ${name}.`));
      child.once('exit', (code, killed) => {
        if (!finishes || code !== 0)
          fail(`${name} exited (${killed ?? code}). Check configuration and port availability.`);
      });
      return child;
    },
    /** Hand the signals back to Node. */
    release() {
      for (const event of STOP) process.off(event, stop);
    },
  };
}

/**
 * Ask a process to shut down (`lifetime.mjs`) and wait until it has.
 * @param {import('node:child_process').ChildProcess} child
 */
export async function drain(child, timeout = Infinity) {
  if (child.connected) child.disconnect();
  const deadline = Date.now() + timeout;
  while (child.pid && child.exitCode === null && child.signalCode === null) {
    if (Date.now() > deadline) {
      child.unref();
      throw new Error(`PID ${child.pid} did not exit. Check it before restarting.`);
    }
    await delay(50);
  }
}
