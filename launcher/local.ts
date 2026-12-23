import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { connectionFilePath, localPaths } from '../cli/target';
import { DATABASE_URL_REQUIRED_MESSAGE } from '../lib/server/database-requirement';
import type { Ready } from './supervisor';

type Web = 'dev' | 'start';
type Paths = ReturnType<typeof localPaths>;
const exists = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const mismatch =
  'Local database records do not match. Restore the original checkout and database directory.';
const old =
  'Found existing OpenMAIC files or settings. Restore DATABASE_URL and retry, or add --init-local to create a separate empty database.';
const busy =
  'This local database is already in use. Use the original terminal or stop it with Ctrl-C.';

// Only an explicit process setting can select executable code. Never search PATH or dotenv.
export function resolveBin(directory?: string) {
  if (!directory || !isAbsolute(directory)) return;
  try {
    for (const name of ['postgres', 'initdb', 'pg_ctl']) {
      const path = join(directory, name);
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

function external(value: string | undefined, source: string) {
  if (value === undefined) return false;
  const url = URL.parse(value);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol)) configError(source);
  return true;
}

export function configuration(root: string, web: Web, systemRoot = '/') {
  if (exists(join(systemRoot, '.dockerenv')) || exists(join(systemRoot, 'run/.containerenv')))
    return;
  const original = process.env;
  if (external(original.DATABASE_URL, 'the environment')) return;
  const mode = web === 'dev' ? 'development' : 'production';
  const files = ['.env.' + mode + '.local', '.env.local', '.env.' + mode, '.env'];
  const present = files.filter((file) => exists(join(root, file)));
  for (const name of present) {
    try {
      const file = join(root, name);
      if (!fs.statSync(file).isFile()) configError(name);
      if (
        web === 'start' &&
        name === '.env.local' &&
        external(parseEnv(fs.readFileSync(file, 'utf8')).DATABASE_URL, name)
      )
        return;
    } catch {
      configError(name);
    }
  }

  // Use this checkout's own Next loader, including its expansion rules. Do not
  // leak its mutations to an ordinary Next invocation or to the invoking CLI.
  const next = createRequire(require.resolve('next/package.json'))('@next/env');
  process.env = { ...original, NODE_ENV: mode };
  let env: NodeJS.ProcessEnv;
  const source = present.join(', ') || 'the environment';
  try {
    const { combinedEnv } = next.loadEnvConfig(
      root,
      web === 'dev',
      { error: () => configError(source) },
      true,
    );
    env = { ...combinedEnv };
    delete env.__NEXT_PROCESSED_ENV;
  } finally {
    process.env = original;
  }
  if (external(env.DATABASE_URL, source)) {
    if (web === 'start')
      throw new Error(
        'Next and serve have different database settings. Set DATABASE_URL in the environment or .env.local.',
      );
    return;
  }
  if (!personal(env)) return;
  const owner = env.OWNER_SINGLE_USER_ID?.trim() || 'local';
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(owner)) configError(source);
  const trace =
    present.length > 0 ||
    ['.env.development', '.env.development.local', '.env.production', '.env.production.local'].some(
      (name) => exists(join(root, name)),
    ) ||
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
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o022)
    throw new Error('Check ownership and permissions of ' + path + '. Do not use links.');
}

function record(paths: Paths, owner: string) {
  const manifest = join(paths.home, 'instance/instance.json');
  if (!exists(manifest) || fs.realpathSync(manifest) !== manifest) throw new Error(mismatch);
  const { systemId } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (typeof systemId !== 'string') throw new Error(mismatch);
  return JSON.stringify({ format: 1, home: paths.home, owner, systemId });
}

export function selection(
  paths: Paths,
  owner: string,
  trace: boolean,
  init: boolean,
  locked = false,
) {
  const { home, checkout, binding } = paths;
  const data = join(checkout, 'data');
  for (const dir of [data, dirname(binding)]) if (exists(dir)) directory(dir);
  if (exists(binding)) {
    try {
      const stat = fs.lstatSync(binding);
      if (
        stat.isFile() &&
        stat.uid === process.getuid?.() &&
        !(stat.mode & 0o077) &&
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
    if (!locked || fs.readdirSync(home).some((name) => name !== 'manager.lock'))
      throw new Error(mismatch);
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

export async function launchLocal(web: Web, args: string[], ready: (info: Ready) => void) {
  const init = args.includes('--init-local');
  const root = fs.realpathSync(process.cwd());
  const settings = configuration(root, web);
  if (!settings) {
    if (init) throw new Error('Remove --init-local to use the configured deployment.');
    return false;
  }
  const bin = resolveBin(process.env.OPENMAIC_PG_BIN);
  if (!bin) {
    if (init) throw new Error(DATABASE_URL_REQUIRED_MESSAGE);
    return false;
  }
  const { env, owner, trace } = settings;
  const { values } = parseArgs({
    args,
    options: { 'init-local': { type: 'boolean' }, port: { type: 'string', short: 'p' } },
  });
  const webPort = Number(values.port ?? env.PORT ?? 3000);
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535)
    throw new Error('Choose a web port between 1 and 65535.');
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
    if (exists(file))
      throw new Error(
        'Another Runtime connection file exists. Stop that Runtime and check its connection file.',
      );
  };
  checkDiscovery(env);
  if (web === 'start' && !exists(join(root, '.next/BUILD_ID')))
    throw new Error('Build the website first with pnpm build, then run openmaic serve again.');
  if (web === 'start' && env.OPENMAIC_RUNTIME_MODE?.trim() === 'embedded')
    throw new Error('Embedded mode is only available with pnpm dev. Unset OPENMAIC_RUNTIME_MODE.');
  const { supervise } = await import('./supervisor');
  if (web === 'start' && !process.connected) return true;
  for (const dir of [dirname(dirname(home)), dirname(home), home]) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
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
          const current = configuration(root, web);
          if (
            !current ||
            current.owner !== owner ||
            selection(paths, owner, current.trace, init, true) !== mode
          )
            throw new Error(mismatch);
          checkDiscovery(current.env);
          if (mode === 'create')
            console.error('Creating an empty database at ' + location + '. ' + recover);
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
