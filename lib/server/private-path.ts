/**
 * Keeps local files private to the account that runs the server. macOS and
 * Linux do this with the mode passed when a file is created, Windows with the
 * access list set here.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const TIMEOUT_MS = 15_000;

function system32(program: string, args: string[]): string {
  // The full path: a program of this name in the working directory or on PATH is not the one.
  const file = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', program);
  return execFileSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

let account: string | undefined;

/** The security identifier of the account this process runs as. */
function currentAccount(): string {
  // Names are localized and depend on the code page; the identifier is neither.
  account ??= /S-1-[\d-]+/.exec(system32('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[0];
  if (!account) throw new Error('Windows did not name the account this process runs as.');
  return account;
}

/**
 * On Windows, leave a file or directory to the current account, SYSTEM and the
 * administrators. Throws when the access list cannot be changed, as on a drive
 * that has none (exFAT). Does nothing elsewhere: pass the mode at creation.
 */
export function restrictToCurrentAccount(target: string, kind: 'file' | 'directory' = 'file') {
  if (process.platform !== 'win32') return;
  const rights = kind === 'directory' ? '(OI)(CI)F' : 'F';
  const grants = [currentAccount(), SYSTEM, ADMINISTRATORS].map((sid) => `*${sid}:${rights}`);
  // `/reset` drops entries set on the file itself, which `/inheritance:r` keeps.
  system32('icacls.exe', [target, '/reset', '/q']);
  system32('icacls.exe', [target, '/inheritance:r', '/grant:r', ...grants, '/q']);
}
