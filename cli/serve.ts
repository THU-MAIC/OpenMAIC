/**
 * `openmaic serve`: runs the Runtime kernel in the foreground, as
 * `pnpm runtime` does, unless one already answers.
 */
import { fork, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CliError, EXIT } from './errors';
import { constants } from 'node:os';

import { createRuntimeClient } from '../runtime/contract/generated/sdk';

import type { Output } from './output';
import {
  CHECKOUT,
  connectionFilePath,
  localPaths,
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

async function managed(out: Output, env: Env, init: boolean) {
  const child = fork(join(CHECKOUT, 'launcher/serve.ts'), init ? ['--init-local'] : [], {
    cwd: CHECKOUT,
    env: env as NodeJS.ProcessEnv,
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', process.stderr, process.stderr, 'ipc'],
    detached: process.platform !== 'win32',
  });
  let fallback = false;
  const stop = () => {
    if (child.connected) child.disconnect();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.on(name, stop);
  try {
    return await new Promise<number | undefined>((resolve, reject) => {
      child.once('error', reject);
      child.on(
        'message',
        (message: {
          fallback?: boolean;
          webUrl: string;
          url: string;
          pid: number;
          connectionFile: string;
        }) => {
          if (message.fallback) {
            fallback = true;
            return;
          }
          const { url, pid, webUrl, connectionFile } = message;
          out.result({ status: 'started', url, pid, webUrl, connectionFile }, 'Open ' + webUrl);
        },
      );
      child.once('exit', (code) => resolve(fallback && code === 0 ? undefined : (code ?? 1)));
    });
  } finally {
    for (const name of signals) process.off(name, stop);
  }
}

export async function serve(
  out: Output,
  env: Env,
  signal: AbortSignal,
  init = false,
): Promise<number> {
  const external =
    env.DATABASE_URL && /^postgres(ql)?:/i.test(env.DATABASE_URL) && URL.canParse(env.DATABASE_URL);
  if (init || (env.OPENMAIC_PG_BIN && !external)) {
    const result = await managed(out, env, init);
    if (result !== undefined) return result;
    signal.throwIfAborted();
  }
  const file = connectionFilePath(env);
  if (existsSync(join(CHECKOUT, 'data/runtime/local.json'))) {
    const { connection } = localPaths();
    if (file === connection || (existsSync(file) && realpathSync(file) === connection))
      throw new CliError(
        EXIT.connection,
        'This connection file belongs to the local database. Choose a different file.',
      );
  }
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
    // On Windows it stays on the console, which delivers the Ctrl-C to it.
    detached: process.platform !== 'win32',
  });
  let forwardedAt = 0;
  const forward = (received: NodeJS.Signals) => {
    // Windows has no signal to pass on: `kill` would end the runtime at once,
    // without its shutdown. Ctrl-C reaches it anyway, through the console.
    if (process.platform === 'win32') return;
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
