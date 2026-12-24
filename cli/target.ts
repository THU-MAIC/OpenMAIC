/**
 * Which runtime a command talks to. For now always the one of this checkout,
 * found through the connection file it writes; connecting to another machine
 * will be another {@link ResolveTarget}, and no command has to change for it.
 *
 * The file holds the local token. Nothing here repeats what the file held,
 * not even in the message about a file that cannot be parsed.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

import type { ConnectionFile } from '../runtime/contract/generated/sdk';

import { CliError, EXIT } from './errors';
import { checkAccess } from './windows';

/** The checkout this CLI is part of, and the directory its runtime runs in. */
export const CHECKOUT = fileURLToPath(new URL('..', import.meta.url));

export type Env = Readonly<Record<string, string | undefined>>;

export interface RuntimeTarget {
  readonly url: string;
  readonly token: string;
  readonly pid: number;
  /** Where the address came from, for messages. */
  readonly source: string;
}

/** Asked again before every request: a restarted runtime has a new address and token. */
export type ResolveTarget = () => RuntimeTarget;

/** There is no usable connection file (yet). */
export class NoTargetError extends CliError {
  constructor(message: string) {
    super(EXIT.connection, message);
    this.name = 'NoTargetError';
  }
}

const CONNECTION_FILE_ENV = 'OPENMAIC_RUNTIME_CONNECTION_FILE';

/** Where the runtime writes its file: it reads `.env.local` too, below the environment. */
export function connectionFilePath(env: Env, checkout = CHECKOUT): string {
  let configured = env[CONNECTION_FILE_ENV];
  if (configured === undefined) {
    try {
      const local = readFileSync(path.join(checkout, '.env.local'), 'utf8');
      configured = parseEnv(local)[CONNECTION_FILE_ENV];
    } catch {
      // No .env.local.
    }
  }
  return path.resolve(checkout, configured?.trim() || 'data/runtime/connection.json');
}

let checked: string | undefined;

export function readConnectionFile(file: string): RuntimeTarget {
  let text: string;
  try {
    const fd = openSync(file, 'r');
    try {
      if (process.platform !== 'win32' && fstatSync(fd).mode & 0o077) {
        throw new CliError(
          EXIT.connection,
          `${file} holds a secret token, but other users of this machine can access it.\n` +
            `Restrict it to yourself with: chmod 600 '${file}'`,
        );
      }
      text = readFileSync(fd, 'utf8');
      // Windows has an access list instead. Reading it starts a program, so do it once per token.
      if (process.platform === 'win32' && text !== checked) {
        try {
          checkAccess(file);
        } catch (error) {
          throw new CliError(
            EXIT.connection,
            `${file} holds a secret token.\n${(error as Error).message}`,
          );
        }
        checked = text;
      }
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    const { code } = error as NodeJS.ErrnoException;
    throw new NoTargetError(
      code === 'ENOENT'
        ? `No runtime is running here: there is no connection file at ${file}.\nStart one with: openmaic serve`
        : `Cannot read the connection file ${file} (${code}).`,
    );
  }
  let contents: Partial<ConnectionFile> | null = null;
  try {
    contents = JSON.parse(text) as Partial<ConnectionFile> | null;
  } catch {
    // Reported below, without the text a parse error quotes.
  }
  const { version, url, token, pid } = contents ?? {};
  if (
    version !== 1 ||
    typeof url !== 'string' ||
    !/^https?:\/\//.test(url) ||
    !URL.canParse(url) ||
    typeof token !== 'string' ||
    // What fits a header: an error about one that does not would quote it.
    !/^[\x21-\x7e]+$/.test(token) ||
    typeof pid !== 'number'
  ) {
    throw new NoTargetError(
      `${file} is not a connection file this CLI can read.\nRestart the runtime to write it again: openmaic serve`,
    );
  }
  return { url, token, pid, source: file };
}

// Derive the private location ourselves. Never follow a path supplied by a checkout file.
export function localPaths(root = CHECKOUT, user = homedir()) {
  const checkout = realpathSync(root);
  const id = createHash('sha256').update(checkout).digest('hex');
  const home = path.join(realpathSync(user), '.openmaic', 'local', id);
  return {
    home,
    checkout,
    binding: path.join(checkout, 'data/runtime/local.json'),
    connection: path.join(home, 'connection.json'),
  };
}

function localConnection(env: Env): string | undefined {
  if (!existsSync(path.join(CHECKOUT, 'data/runtime/local.json'))) return;
  const { connection } = localPaths();
  if (!existsSync(connection)) return;
  let configured = env.DATABASE_URL;
  const file = path.join(CHECKOUT, '.env.local');
  if (configured === undefined && existsSync(file))
    configured = parseEnv(readFileSync(file, 'utf8')).DATABASE_URL;
  if (configured === undefined) return connection;
}

export const localTarget =
  (env: Env): ResolveTarget =>
  () => {
    const file = connectionFilePath(env);
    if (file !== path.resolve(CHECKOUT, 'data/runtime/connection.json'))
      return readConnectionFile(file);
    const local = localConnection(env);
    if (local && existsSync(file))
      throw new CliError(EXIT.connection, 'Two runtimes found. Stop one before continuing.');
    return readConnectionFile(local ?? file);
  };
