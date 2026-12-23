import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { openInstance } from './postgres/instance';
import { currentBundle } from '../runtime/bundle.mjs';
import { check, exists, privatePath, read, type Options } from './postgres/files';

interface Launch extends Options {
  mode: 'create' | 'open';
  web: 'dev' | 'start';
  webDirectory: string;
  webPort: number;
  appEnv?: NodeJS.ProcessEnv;
  embedded?: boolean;
  beforeStart?: () => void;
  onOpen?: () => void;
  startupMs?: number;
  shutdownMs?: number;
}

export interface Ready {
  url: string;
  webUrl: string;
  connectionFile: string;
  pid: number;
  applied: number;
}

const host = '127.0.0.1';
const preload = pathToFileURL(join(__dirname, 'lifetime.mjs')).href;
const project = resolve(__dirname, '..');
const gateway = join(project, 'scripts/sandbox-preview-gateway.mjs');

// Learner pages need an origin of their own. An operator who already names a preview
// origin or gateway key runs that gateway, so leave those settings and the port alone.
export function managedPreview(env: Partial<NodeJS.ProcessEnv>, webPort: number) {
  if (env.OPENMAIC_SANDBOX_PREVIEW_ORIGIN?.trim() || env.OPENMAIC_PREVIEW_GATEWAY_KEY?.trim())
    return;
  const offset = webPort + 201 > 65535 ? -201 : 201;
  const port = Number(env.OPENMAIC_PREVIEW_LISTEN_PORT?.trim() || webPort + offset);
  check(
    Number.isInteger(port) && port > 0 && port <= 65535 && port !== webPort,
    'Set OPENMAIC_PREVIEW_LISTEN_PORT to a free port other than the web port.',
  );
  return {
    port,
    settings: {
      OPENMAIC_SANDBOX_PREVIEW_ORIGIN: `http://{id}.localhost:${port}`,
      OPENMAIC_PREVIEW_GATEWAY_KEY: randomBytes(32).toString('hex'),
    },
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

// An inconclusive probe also blocks reuse. Never terminate a PID from disk.
function listening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port });
    function done(result: boolean) {
      socket.destroy();
      resolve(result);
    }
    socket.setTimeout(500, () => done(true));
    socket.once('connect', () => done(true));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'ECONNREFUSED'));
  });
}

async function quiescent(dir: string, timeout: number) {
  if (!exists(dir)) return;
  privatePath(dir, true);
  const deadline = Date.now() + timeout;
  for (;;) {
    const files = fs.readdirSync(dir);
    const live: number[] = [];
    const ports = new Set<number>();
    for (const file of files) {
      const match = /^(?:pid-|port-(\d+)-)(\d+)$/.exec(file);
      check(match && Number(match[2]) > 1, `Unknown process record in ${dir}`);
      if (match[1]) ports.add(Number(match[1]));
      if (alive(Number(match[2]))) live.push(Number(match[2]));
    }
    if (!live.length) {
      for (const port of ports)
        check(!(await listening(port)), `Previous service port ${port} is still in use.`);
      for (const file of files) fs.unlinkSync(join(dir, file));
      fs.rmdirSync(dir);
      return;
    }
    check(
      Date.now() < deadline,
      `Previous service PID ${live.join(', ')} may still be active. Check ${dir} and stop it manually.`,
    );
    await delay(100);
  }
}

async function capabilities(url: string, owner: string, signal: AbortSignal, token?: string) {
  const response = await fetch(url, {
    headers: token ? { authorization: 'Bearer ' + token } : {},
    redirect: 'error',
    signal,
  });
  check(response.ok, `Readiness failed (HTTP ${response.status}).`);
  const data = await response.json();
  check(
    data.principal?.channel === (token ? 'local' : 'service') &&
      data.principal.ownerId === owner &&
      typeof data.contractVersion === 'string' &&
      Array.isArray(data.features),
    'Unexpected capabilities or owner.',
  );
  return data.contractVersion as string;
}

async function drain(child: ChildProcess, timeout: number) {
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

// Foreground, managed-only entry. No discovery or automatic database selection.
export async function supervise(options: Launch, ready: (info: Ready) => void) {
  const { home, owner, webPort, webDirectory } = options;
  check(Number.isInteger(webPort) && webPort > 0 && webPort <= 65535, 'Select a valid web port.');
  const preview = managedPreview(options.appEnv ?? {}, webPort);
  const webUrl = `http://${host}:${webPort}`;
  const dir = join(home, 'processes');
  const timeout = options.shutdownMs ?? 45000;
  const children: ChildProcess[] = [];
  const abort = new AbortController();
  const requestStop = () => abort.abort('stop');
  const fail = (reason: string) => abort.abort(new Error(reason));
  // The website compiles for its first request, which takes minutes on a slow computer.
  const startup = setTimeout(() => fail('Startup timed out.'), options.startupMs ?? 300000);
  let database: Awaited<ReturnType<typeof openInstance>> | undefined;
  let phase = 'Runtime build';
  // `launcher/child.ts`, from the build of the Runtime.
  let entry: string;
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  process.on('SIGHUP', requestStop);
  process.on('disconnect', requestStop);

  async function wait(test: () => boolean) {
    while (!test()) {
      abort.signal.throwIfAborted();
      await delay(50);
    }
    abort.signal.throwIfAborted();
  }

  const serving = (port: number) =>
    wait(() => fs.readdirSync(dir).some((f) => f.startsWith(`port-${port}-`)));

  function launch(role: 'migrate' | 'runtime' | 'web' | 'preview gateway', env: NodeJS.ProcessEnv) {
    abort.signal.throwIfAborted();
    const web = role === 'web';
    const own = role === 'migrate' || role === 'runtime';
    const file = web ? require.resolve('next/dist/bin/next') : own ? entry : gateway;
    const args = web ? [options.web, '-H', host, '-p', String(webPort)] : own ? [role] : [];
    const child = fork(file, args, {
      cwd: webDirectory,
      detached: true,
      // Their logs, on stderr: the standard output of `serve` is its result.
      stdio: ['ignore', 2, 2, 'ipc'],
      // The bundle's errors then name the source file and line.
      execArgv: own ? ['--enable-source-maps'] : [],
      env: { ...env, OPENMAIC_ENTRY: file, NODE_OPTIONS: '--import=' + preload },
    });
    children.push(child);
    const result: { url?: string; applied?: number } = {};
    child.on('error', () => fail(`Cannot start ${role}.`));
    child.on('message', (message: { reason?: string; url?: string; applied?: number }) => {
      if (!own) return;
      if (message.reason) fail(message.reason);
      else Object.assign(result, message);
    });
    child.once('exit', (code) => {
      if (role !== 'migrate' || code !== 0)
        fail(`${role} exited (${code}). Check configuration and port availability.`);
    });
    return { child, result };
  }

  try {
    entry = join(await currentBundle(), 'managed.mjs');
    abort.signal.throwIfAborted();
    phase = 'PostgreSQL';
    database = await openInstance(options, options.mode, async () => {
      options.beforeStart?.();
      await quiescent(dir, Math.min(timeout, 5000));
    });
    options.onOpen?.();
    fs.mkdirSync(dir, { mode: 0o700 });
    const production = options.web === 'start';
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      NODE_ENV: production ? 'production' : 'development',
      OPENMAIC_PROCESS_DIR: dir,
      DATABASE_URL: database.databaseUrl,
    };
    phase = 'schema bootstrap';
    const migration = launch('migrate', env);
    await wait(() => migration.child.exitCode === 0);
    const applied = migration.result.applied;
    check(typeof applied === 'number', 'Migration task did not confirm success.');

    phase = 'Runtime workers and capabilities';
    const connectionFile = join(home, 'connection.json');
    const shared = {
      ...options.appEnv,
      ...env,
      // Provider SDKs look for profiles under the invoking user's home.
      // Migrations and isolated supervisor tests keep the private home.
      HOME: options.appEnv?.HOME ?? home,
      OPENMAIC_SECRET_KEY: database.instanceSecret,
      OWNER_SINGLE_USER: 'true',
      OWNER_SINGLE_USER_ID: owner,
      OPENMAIC_CLASSROOMS_DIR: join(database.directory, 'app-data/classrooms'),
      OPENMAIC_RUNTIME_SERVICE_KEY: randomBytes(32).toString('hex'),
      OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile,
      OPENMAIC_RUNTIME_HOST: host,
      OPENMAIC_RUNTIME_PORT: '0',
      // Projects are taught by the agent. An explicit value, even an empty one, wins.
      OPENMAIC_AGENT_RUNTIME_ENABLED: options.appEnv?.OPENMAIC_AGENT_RUNTIME_ENABLED ?? 'true',
      ...(preview && {
        OPENMAIC_APP_ORIGIN: options.appEnv?.OPENMAIC_APP_ORIGIN?.trim() || webUrl,
        ...preview.settings,
      }),
    };
    const startWeb = async (url?: string) => {
      phase = 'web server and forwarding';
      check(!(await listening(webPort)), `Web port ${webPort} is occupied.`);
      launch('web', {
        ...shared,
        OPENMAIC_RUNTIME_MODE: url ? 'external' : 'embedded',
        OPENMAIC_RUNTIME_URL: url,
        NEXT_TELEMETRY_DISABLED: '1',
        NEXT_EXIT_TIMEOUT_MS: '35000',
      });
      await serving(webPort);
    };
    function readRuntime() {
      privatePath(connectionFile);
      try {
        return JSON.parse(read(connectionFile));
      } catch {
        throw new Error('Invalid Runtime connection file.');
      }
    }
    const runtime = options.embedded ? undefined : launch('runtime', shared);
    if (runtime) await wait(() => !!runtime.result.url);
    else {
      await startWeb();
      await wait(() => exists(connectionFile) && exists(join(dir, 'pid-' + readRuntime().pid)));
    }
    const { url, token, pid } = readRuntime();
    check(
      Number.isSafeInteger(pid) &&
        typeof url === 'string' &&
        (!runtime || (pid === runtime.child.pid && url === runtime.result.url)) &&
        /^http:\/\/127\.0\.0\.1:\d+$/.test(url) &&
        exists(join(dir, `port-${new URL(url).port}-${pid}`)) &&
        token,
      'Invalid Runtime connection file.',
    );
    const contract = await capabilities(url + '/v1/capabilities', owner, abort.signal, token);

    if (runtime) await startWeb(url);
    check(
      (await capabilities(webUrl + '/api/v1/capabilities', owner, abort.signal)) === contract,
      'Runtime contract mismatch.',
    );
    if (preview) {
      phase = 'project preview gateway';
      check(
        !(await listening(preview.port)),
        `Preview port ${preview.port} is occupied. Stop the process using it or set OPENMAIC_PREVIEW_LISTEN_PORT.`,
      );
      // It serves learner pages, so it gets no database, provider or instance secret.
      launch('preview gateway', {
        PATH: env.PATH,
        HOME: home,
        NODE_ENV: env.NODE_ENV,
        OPENMAIC_PROCESS_DIR: dir,
        ...preview.settings,
        OPENMAIC_PREVIEW_BACKEND_ORIGIN: webUrl,
        OPENMAIC_PREVIEW_LISTEN_HOST: host,
        OPENMAIC_PREVIEW_LISTEN_PORT: String(preview.port),
      });
      await serving(preview.port);
    }
    abort.signal.throwIfAborted();
    clearTimeout(startup);
    phase = 'running services';
    ready({ url, pid, webUrl, connectionFile, applied });
    await new Promise<void>((done) => {
      if (abort.signal.aborted) done();
      else abort.signal.addEventListener('abort', () => done(), { once: true });
    });
    abort.signal.throwIfAborted();
  } catch (e) {
    if (abort.signal.reason !== 'stop') {
      const reason = abort.signal.reason ?? e;
      const message = reason instanceof Error ? reason.message : 'Startup failed.';
      throw new Error(database ? `Local ${phase}: ${message}` : message);
    }
  } finally {
    clearTimeout(startup);
    try {
      if (database) {
        let failure;
        for (const child of children.reverse()) {
          try {
            await drain(child, timeout);
          } catch (e) {
            failure ??= e;
          }
        }
        if (failure) throw failure;
        await quiescent(dir, timeout);
        await database.stop();
      }
    } finally {
      process.off('SIGINT', requestStop);
      process.off('SIGTERM', requestStop);
      process.off('SIGHUP', requestStop);
      process.off('disconnect', requestStop);
    }
  }
}
