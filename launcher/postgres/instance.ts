import fs from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  acquire,
  check,
  checkTree,
  control,
  credentials,
  exists,
  failure,
  inspect,
  locale,
  privatePath,
  provision,
  save,
  space,
  UNUSED_HOME,
  type Options,
} from './files';
import { platform } from './platform';
import { discard, init, retire, start, stop, transport, version } from './server';

function offline(root: string, options: Options) {
  check(
    !exists(join(root, 'pg/postmaster.pid')) && control(root).offline,
    'Stop PostgreSQL cleanly before copying.',
  );
  inspect(root, options);
}

function copyTree(source: string, destination: string) {
  fs.mkdirSync(destination, { mode: 0o700 });
  // Install the manifest last. Even a stopped, half-copied backup must fail inspection.
  const entries = fs.readdirSync(source, { withFileTypes: true });
  entries.sort((a, b) => Number(a.name === 'instance.json') - Number(b.name === 'instance.json'));
  for (const entry of entries) {
    const from = join(source, entry.name),
      to = join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

function coldCopy(options: Options, source: string, destination: string) {
  const parent = dirname(destination);
  privatePath(parent, true);
  platform.checkAccess(parent);
  check(
    !exists(destination) && !destination.startsWith(source + sep),
    'Choose a new backup or restore destination.',
  );
  const size = checkTree(source);
  offline(source, options);
  space(parent, size);
  copyTree(source, destination);
  check(checkTree(destination) === size, 'Incomplete cold copy.');
  offline(destination, options);
}

export function backup(options: Options, destination: string) {
  let release: (() => void) | undefined;
  try {
    release = acquire(options);
    coldCopy(options, join(options.home, 'instance'), destination);
  } catch (e) {
    throw failure(options, e);
  } finally {
    release?.();
  }
}

type Mode = 'open' | 'create' | { restoreFrom: string };

async function prepare(options: Options, mode: Mode) {
  const { home, bin } = options;
  const root = join(home, 'instance');
  const stage = join(home, 'initializing');
  version(bin);
  if (mode !== 'open') {
    check(
      fs.readdirSync(home).every((name) => UNUSED_HOME.includes(name)),
      'Create or restore requires an empty managed home.',
    );
    if (mode === 'create') {
      const ctype = locale();
      try {
        fs.mkdirSync(stage, { mode: 0o700 });
        provision(stage, options);
        await init(bin, stage, ctype);
        const cluster = credentials(stage, options, ctype);
        const server = await start(options, cluster, true);
        await stop(options, server);
        save(cluster);
        checkTree(stage);
      } catch (e) {
        // Nothing was stored yet. Let the next start begin again.
        discard(options, stage);
        throw e;
      }
    } else {
      coldCopy(options, mode.restoreFrom, stage);
    }
    check(!exists(root), 'Instance already exists.');
    await platform.rename(stage, root);
  }
  const cluster = inspect(root, options);
  checkTree(root);
  await retire(options, cluster);
  return start(options, cluster);
}

// The caller must keep this handle until every consumer has disconnected.
// Failed shutdown retains the lock, so callers can drain clients and retry.
export async function openInstance(
  options: Options,
  mode: Mode = 'open',
  beforeStart?: () => Promise<void>,
) {
  let release: (() => void) | undefined;
  try {
    release = acquire(options);
    // Check the previous process tree under the same lock, before touching PostgreSQL.
    await beforeStart?.();
    const server = await prepare(options, mode);
    const unlock = release;
    const { root, app, secret } = server.cluster;
    let closing: Promise<void> | undefined;
    return {
      directory: root,
      databaseUrl: transport.url(server, app),
      instanceSecret: secret,
      stop() {
        return (closing ??= stop(options, server)
          .then(unlock)
          .catch((e) => {
            closing = undefined;
            throw failure(options, e);
          }));
      },
    };
  } catch (e) {
    release?.();
    throw failure(options, e);
  }
}
