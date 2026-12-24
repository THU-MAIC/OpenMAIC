/**
 * The connection file: how a client on this machine finds the runtime and
 * proves it may act as the owner of this installation. Holds the local token,
 * so it is written readable by its owner only (0600, or the access list that
 * means the same on Windows), replaced atomically, and removed when the
 * process that wrote it exits.
 *
 * Several runtimes may use one file: a web server next to `pnpm runtime`, or
 * several web servers on one data directory. All of them serve the same
 * database, so it does not matter which one the file names, only that it is
 * one that runs ({@link holdConnectionFile}).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ConnectionFile } from '@/runtime/contract';
import { createLogger } from '@/lib/logger';
import { restrictToCurrentAccount } from '@/lib/server/private-path';
import { CONNECTION_FILE_ENV } from '@/runtime/server/config';

const log = createLogger('Runtime');

const CHECK_INTERVAL_MS = 5_000;
/** A runtime touches its file at every check: an older one belongs to a process that is gone. */
const STALE_MS = 30_000;
const ANSWER_TIMEOUT_MS = 2_000;

/** The file cannot be made private to this account, so no token was written to it. */
export class ConnectionFileNotPrivateError extends Error {
  constructor(file: string, options: ErrorOptions) {
    super(
      `${file} cannot be made private to this account, so it was not written. ` +
        `Set ${CONNECTION_FILE_ENV} to a path on an NTFS drive, for example in your user folder.`,
      options,
    );
    this.name = 'ConnectionFileNotPrivateError';
  }
}

function restrict(file: string, target: string, kind?: 'directory') {
  try {
    restrictToCurrentAccount(target, kind);
  } catch (cause) {
    throw new ConnectionFileNotPrivateError(file, { cause });
  }
}

export function writeConnectionFile(file: string, contents: ConnectionFile): void {
  const directory = path.dirname(file);
  // Only a directory made here: a configured one may hold other files.
  if (fs.mkdirSync(directory, { recursive: true, mode: 0o700 }))
    restrict(file, directory, 'directory');
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      // While it is still empty.
      restrict(file, temporary);
      fs.writeFileSync(fd, `${JSON.stringify(contents, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The mode passed to open is reduced by the umask, never widened; this
    // makes it exact.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** What the file says, or undefined when it is missing or not a connection file. */
function readConnectionFile(file: string): Partial<ConnectionFile> | undefined {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ConnectionFile> | null) ?? {};
  } catch {
    return undefined;
  }
}

/** Whether the runtime a file names is there and takes the file's token. */
async function answers({ url, token }: Partial<ConnectionFile>): Promise<boolean> {
  try {
    const response = await fetch(`${url}/v1/capabilities`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Keep the connection file pointing at a runtime that runs, from now until
 * `release`:
 *
 * - At startup a file whose runtime answers is left alone; any other is
 *   replaced.
 * - Afterwards a missing file is written, and so is one whose runtime neither
 *   answers nor touched it lately. Both conditions, because a runtime in
 *   another container may share the file and not be reachable from here.
 * - `release` (synchronous, for an `exit` handler) removes the file only if it
 *   is this runtime's. Another one then writes its own within seconds.
 *
 * A file that cannot be written costs the clients that need it, not the
 * runtime: it is logged and tried again. One that cannot be made private is
 * a setting to correct: with `requirePrivate` that rejects at startup, otherwise
 * it is logged and there is no file.
 */
export async function holdConnectionFile(
  file: string,
  contents: ConnectionFile,
  { checkIntervalMs = CHECK_INTERVAL_MS, staleMs = STALE_MS, requirePrivate = false } = {},
): Promise<{ release(): void }> {
  let released = false;
  let failed = false;
  let impossible = false;
  const claim = (starting = false) => {
    // The drive has no access lists, so another attempt would end the same.
    if (released || impossible) return;
    try {
      writeConnectionFile(file, contents);
      failed = false;
    } catch (error) {
      impossible = error instanceof ConnectionFileNotPrivateError;
      if (impossible && starting && requirePrivate) throw error;
      if (!failed) {
        log.error(`Cannot write ${file}; local clients such as openmaic cannot connect:`, error);
      }
      failed = true;
    }
  };

  const found = readConnectionFile(file);
  if (found && (await answers(found))) {
    log.info(`${file} names another runtime that is running (pid ${found.pid}); leaving it`);
  } else {
    claim(true);
  }

  const check = async () => {
    const current = readConnectionFile(file);
    if (!current) return claim();
    if (current.token === contents.token) return fs.utimesSync(file, new Date(), new Date());
    if (Date.now() - fs.statSync(file).mtimeMs < staleMs || (await answers(current))) return;
    claim();
  };
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void check()
      // The file went away between two calls: the next check sees that.
      .catch(() => {})
      .finally(() => {
        checking = false;
      });
  }, checkIntervalMs);
  timer.unref();

  return {
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      if (readConnectionFile(file)?.token === contents.token) fs.rmSync(file, { force: true });
    },
  };
}
