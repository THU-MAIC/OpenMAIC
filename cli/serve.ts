/**
 * `openmaic serve`: runs the Runtime kernel in the foreground, as
 * `pnpm runtime` does, unless one already answers.
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';

import { createRuntimeClient } from '../runtime/contract/generated/sdk';

import type { Output } from './output';
import {
  CHECKOUT,
  connectionFilePath,
  NoTargetError,
  readConnectionFile,
  type Env,
  type RuntimeTarget,
} from './target';

/** The arguments of the `runtime` script in the root package.json (a test keeps them equal). */
export const RUNTIME_ARGS = [
  '--env-file-if-exists=.env.local',
  '--import',
  'tsx',
  '--import',
  './eval/shared/node-conditions.mjs',
  'runtime/main.ts',
];

const PROBE_TIMEOUT_MS = 5_000;
const READY_POLL_MS = 100;
const REPEAT_MS = 1_000;

/** The target of the connection file, unless there is none to use yet. */
function written(file: string): RuntimeTarget | null {
  try {
    return readConnectionFile(file);
  } catch (error) {
    if (error instanceof NoTargetError) return null;
    throw error;
  }
}

/** The runtime the file names, if it answers its token. Anything else is a leftover file. */
async function running(file: string, signal: AbortSignal): Promise<RuntimeTarget | null> {
  const target = written(file);
  if (!target) return null;
  try {
    const client = createRuntimeClient({ baseUrl: target.url, token: target.token });
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    await client.getCapabilities({}, { signal: AbortSignal.any([signal, timeout]) });
    return target;
  } catch {
    // Ctrl-C while asking: start nothing.
    signal.throwIfAborted();
    return null;
  }
}

export async function serve(out: Output, env: Env, signal: AbortSignal): Promise<number> {
  const file = connectionFilePath(env);
  const existing = await running(file, signal);
  if (existing) {
    const { url, pid } = existing;
    out.result(
      { status: 'already_running', url, pid, connectionFile: file },
      `A runtime is already running at ${url}`,
    );
    return 0;
  }

  const child = spawn(process.execPath, RUNTIME_ARGS, {
    cwd: CHECKOUT,
    env: env as NodeJS.ProcessEnv,
    // Its log is not this command's result.
    stdio: ['ignore', process.stderr, process.stderr],
    // Out of the terminal's process group: a Ctrl-C reaches it from here only.
    detached: process.platform !== 'win32',
  });
  let forwardedAt = 0;
  const forward = (received: NodeJS.Signals) => {
    // A second signal ends a runtime that is still draining, so one Ctrl-C
    // must not count twice (under pnpm it arrives twice).
    if (Date.now() - forwardedAt < REPEAT_MS) return;
    forwardedAt = Date.now();
    child.kill(received === 'SIGHUP' ? 'SIGTERM' : received);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.on(name, forward);

  const ready = setInterval(() => {
    let target: RuntimeTarget | null = null;
    try {
      target = written(file);
    } catch {
      // Not the file this runtime writes.
    }
    if (target?.pid !== child.pid || !target) return;
    clearInterval(ready);
    const { url, pid } = target;
    out.result(
      { status: 'started', url, pid, connectionFile: file },
      `The runtime is ready at ${url}`,
    );
  }, READY_POLL_MS);

  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, killedBy) =>
        resolve(code ?? 128 + (killedBy ? constants.signals[killedBy] : 0)),
      );
    });
  } finally {
    clearInterval(ready);
    for (const name of signals) process.off(name, forward);
  }
}
