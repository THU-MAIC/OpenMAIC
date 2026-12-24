import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { connectionFilePath, localPaths, readConnectionFile } from '../cli/target';
import { restrictToCurrentAccount } from '../lib/server/private-path';
import { UNUSED_HOME } from './postgres/files';
import { bundledBin } from './postgres/package';
import { platform } from './postgres/platform';
import { supervise, type Ready } from './supervisor';

/** `start` is `next start`, which only Next's settings configure. `serve` also runs without it. */
type Command = 'dev' | 'start' | 'serve';
type Paths = ReturnType<typeof localPaths>;
const exists = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const mismatch =
  'Local database records do not match. Restore the original checkout and database directory.';
const old =
  'Found data or settings of an earlier database. Restore DATABASE_URL, or add --init-local to start with an empty one.';
const busy =
  'This local database is already in use. Use the original terminal or stop it with Ctrl-C.';

// OPENMAIC_PG_BIN replaces the bundled programs. Never search PATH or dotenv for them.
export function resolveBin(directory?: string) {
  if (!directory || !isAbsolute(directory)) return;
  try {
    for (const name of ['postgres', 'initdb', 'pg_ctl']) {
      const path = join(directory, platform.program(name));
      if (!fs.statSync(path).isFile()) return;
      fs.accessSync(path, fs.constants.X_OK);
    }
    return fs.realpathSync(directory);
  } catch {
    return;
  }
}

function configError(file: string): never {
  throw new Error('Check DATABASE_URL and settings in ' + file + ' before starting.');
}

/** Whether a database is configured. The application judges its URL, as it always did. */
function external(value: string | undefined, source: string) {
  if (value === undefined) return false;
  if (!value.trim()) throw new Error('DATABASE_URL is blank in ' + source + '. Set or remove it.');
  return true;
}

/** Whether a settings file keeps a database URL commented out, other than the example's. */
function mentionsDatabase(root: string, file: string) {
  const urls = (name: string) =>
    exists(join(root, name))
      ? [
          ...fs
            .readFileSync(join(root, name), 'utf8')
            .matchAll(/^\s*#[\s#]*(?:export\s+)?DATABASE_URL\s*=\s*(\S+)/gm),
        ].map((match) => match[1])
      : [];
  const example = urls('.env.example');
  return urls(file).some((url) => !example.includes(url));
}

/** Clears what a crashed Runtime left behind: a connection file naming a process that is gone. */
export function clearDiscovery(file: string) {
  if (!exists(file)) return;
  let gone = false;
  try {
    const { pid } = readConnectionFile(file);
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, 0);
  } catch (error) {
    gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  if (!gone)
    throw new Error(
      'OpenMAIC already runs here with another database. Stop it first, or delete ' +
        file +
        ' if it is not running.',
    );
  fs.rmSync(file, { force: true });
}

export function configuration(root: string, command: Command, systemRoot = '/') {
  const original = process.env;
  if (
    exists(join(systemRoot, '.dockerenv')) ||
    exists(join(systemRoot, 'run/.containerenv')) ||
    original.KUBERNETES_SERVICE_HOST
  )
    return;
  if (external(original.DATABASE_URL, 'the environment')) return;
  const mode = command === 'dev' ? 'development' : 'production';
  const files = ['.env.' + mode + '.local', '.env.local', '.env.' + mode, '.env'];
  const present = files.filter((file) => exists(join(root, file)));
  for (const name of present) {
    try {
      const file = join(root, name);
      if (!fs.statSync(file).isFile()) configError(name);
      if (
        command === 'serve' &&
        name === '.env.local' &&
        parseEnv(fs.readFileSync(file, 'utf8')).DATABASE_URL?.trim()
      )
        return;
    } catch {
      configError(name);
    }
  }

  // Use this checkout's own Next loader, including its expansion rules. Do not
  // leak its mutations to an ordinary Next invocation or to the invoking CLI.
  const load = createRequire(require.resolve('next/package.json'));
  const next = load('@next/env');
  // It keeps what it read, and an ordinary `next start` in this process has to read for itself.
  delete load.cache[load.resolve('@next/env')];
  process.env = { ...original, NODE_ENV: mode };
  let env: NodeJS.ProcessEnv;
  const source = present.join(', ') || 'the environment';
  try {
    const { combinedEnv } = next.loadEnvConfig(
      root,
      command === 'dev',
      { error: () => configError(source) },
      true,
    );
    env = { ...combinedEnv };
    delete env.__NEXT_PROCESSED_ENV;
  } finally {
    process.env = original;
  }
  if (external(env.DATABASE_URL, source)) {
    if (command === 'serve')
      throw new Error(
        'Next and serve have different database settings. Set DATABASE_URL in the environment or .env.local.',
      );
    return;
  }
  if (!personal(env)) return;
  const owner = env.OWNER_SINGLE_USER_ID?.trim() || 'local';
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(owner)) configError(source);
  // Settings files alone say nothing: the setup steps create .env.local for the API keys.
  const trace =
    [
      '.env',
      '.env.local',
      '.env.development',
      '.env.development.local',
      '.env.production',
      '.env.production.local',
    ].some((name) => mentionsDatabase(root, name)) ||
    [
      'OPENMAIC_DB_PORT',
      'OPENMAIC_RUNTIME_CONNECTION_FILE',
      'OPENMAIC_SECRET_KEY',
      'OPENMAIC_CLASSROOMS_DIR',
    ].some((key) => env[key] !== undefined);
  return { env, owner, trace };
}

function personal(env: NodeJS.ProcessEnv) {
  if (
    env.PERSISTENCE_SHARED_OWNER_ID ||
    env.ACCESS_CODE ||
    env.OPENMAIC_RUNTIME_URL ||
    env.OPENMAIC_RUNTIME_SERVICE_KEY ||
    env.OPENMAIC_RUNTIME_HOST ||
    env.OPENMAIC_RUNTIME_PORT ||
    (env.OPENMAIC_RUNTIME_MODE && env.OPENMAIC_RUNTIME_MODE.trim() !== 'embedded')
  )
    return false;
  const single = env.OWNER_SINGLE_USER?.trim().toLowerCase();
  return single === undefined ? !env.OWNER_SINGLE_USER_ID : single === 'true' || single === '1';
}

function directory(path: string) {
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || !platform.isTrusted(stat, 0o022))
    throw new Error('Check ownership and permissions of ' + path + '. Do not use links.');
}

function record(paths: Paths, owner: string) {
  const manifest = join(paths.home, 'instance/instance.json');
  if (!exists(manifest) || fs.realpathSync(manifest) !== manifest) throw new Error(mismatch);
  const { systemId } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (typeof systemId !== 'string') throw new Error(mismatch);
  return JSON.stringify({ format: 1, home: paths.home, owner, systemId });
}

export function selection(paths: Paths, owner: string, trace: boolean, init: boolean) {
  const { home, checkout, binding } = paths;
  const data = join(checkout, 'data');
  for (const dir of [data, dirname(binding)]) if (exists(dir)) directory(dir);
  if (exists(binding)) {
    try {
      const stat = fs.lstatSync(binding);
      if (
        stat.isFile() &&
        platform.isTrusted(stat, 0o077) &&
        fs.readFileSync(binding, 'utf8') === record(paths, owner)
      )
        return 'open';
    } catch {
      /* Fail closed even when one side of the binding has disappeared. */
    }
    throw new Error(mismatch);
  }
  if (exists(home)) {
    directory(home);
    // Another start may be creating it right now. The lock tells that from an interrupted one.
    const started = [...UNUSED_HOME, 'initializing', 'socket'];
    if (fs.readdirSync(home).some((name) => !started.includes(name))) throw new Error(mismatch);
  }
  if (!init && (trace || exists(data))) throw new Error(old);
  return 'create';
}

function bind(paths: Paths, owner: string) {
  for (const dir of [join(paths.checkout, 'data'), dirname(paths.binding)]) {
    if (!exists(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    directory(dir);
  }
  fs.writeFileSync(paths.binding, record(paths, owner), { flag: 'wx', mode: 0o600, flush: true });
}

function programs() {
  const configured = process.env.OPENMAIC_PG_BIN;
  if (!configured) return bundledBin();
  const bin = resolveBin(configured);
  if (!bin) throw new Error('OPENMAIC_PG_BIN is not a PostgreSQL 16 bin directory.');
  return bin;
}

function webPortOf(args: string[], env: NodeJS.ProcessEnv) {
  let port: string | undefined;
  try {
    ({ port } = parseArgs({
      args,
      options: { 'init-local': { type: 'boolean' }, port: { type: 'string', short: 'p' } },
    }).values);
  } catch {
    throw new Error('The local database only takes --port. Set DATABASE_URL to use other options.');
  }
  const value = Number(port ?? env.PORT ?? 3000);
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error('Choose a web port between 1 and 65535.');
  return value;
}

export async function launchLocal(command: Command, args: string[], ready: (info: Ready) => void) {
  const web = command === 'dev' ? 'dev' : 'start';
  const init = args.includes('--init-local');
  const root = fs.realpathSync(process.cwd());
  const settings = configuration(root, command);
  if (!settings) {
    if (init) throw new Error('Remove --init-local to use the configured deployment.');
    return false;
  }
  const { env, owner, trace } = settings;
  const bin = programs();
  if (process.getuid?.() === 0)
    throw new Error(
      'The local database cannot run as root. Use another account, or set DATABASE_URL.',
    );
  const webPort = webPortOf(args, env);
  const paths = localPaths(root);
  const { home } = paths;
  const mode = selection(paths, owner, trace, init);
  const checkDiscovery = (settings: NodeJS.ProcessEnv) => {
    const file = join(root, 'data/runtime/connection.json');
    // The CLI reads .env.local even when a Next-specific override masks it.
    if ([settings, process.env].some((source) => connectionFilePath(source, root) !== file))
      throw new Error(
        'Unset OPENMAIC_RUNTIME_CONNECTION_FILE to use the local database, or restore DATABASE_URL.',
      );
    clearDiscovery(file);
  };
  checkDiscovery(env);
  if (web === 'start' && !exists(join(root, '.next/BUILD_ID')))
    throw new Error('Build the website first with pnpm build, then start again.');
  if (web === 'start' && env.OPENMAIC_RUNTIME_MODE?.trim() === 'embedded')
    throw new Error('Embedded mode is only available with pnpm dev. Unset OPENMAIC_RUNTIME_MODE.');
  if (command === 'serve' && !process.connected) return true;
  for (const dir of [dirname(dirname(home)), dirname(home), home]) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      // Everything in it takes over this access list.
      if (dir === home) restrictToCurrentAccount(home, 'directory');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    directory(dir);
  }
  const location = join(home, 'instance');
  const recover =
    'Used another database? Stop here, restore DATABASE_URL and restart. Your old database was not moved.';
  try {
    await supervise(
      {
        home,
        bin,
        owner,
        mode,
        web,
        webDirectory: root,
        webPort,
        appEnv: env,
        externalSecret: env.OPENMAIC_SECRET_KEY,
        embedded: env.OPENMAIC_RUNTIME_MODE?.trim() === 'embedded',
        beforeStart() {
          const current = configuration(root, command);
          if (
            !current ||
            current.owner !== owner ||
            selection(paths, owner, current.trace, init) !== mode
          )
            throw new Error(mismatch);
          checkDiscovery(current.env);
          if (mode === 'create')
            console.error(
              'Creating an empty database at ' + location + '. ' + recover + platform.patience,
            );
        },
        onOpen() {
          if (mode === 'create') bind(paths, owner);
        },
      },
      (info) => {
        console.error(
          'Local database: ' +
            location +
            ' (owner: ' +
            owner +
            ').' +
            (mode === 'create' ? ' ' + recover : ''),
        );
        ready(info);
      },
    );
  } catch (error) {
    const message = (error as Error).message;
    if (message.includes('database is locked')) throw new Error(busy);
    throw error;
  }
  return true;
}
