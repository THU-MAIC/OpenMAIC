// What differs between operating systems, together with socket.ts and loopback.ts, the two
// ways to reach the server. The rest of the launcher does not ask which system it runs on.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const { NODE_ENV } = process.env;

/** `absent` has the errors that mean there is no such process of ours. */
export function running(pid: number, absent = ['ESRCH']) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (absent.includes((e as NodeJS.ErrnoException).code!)) return false;
    throw e;
  }
}

export interface Platform {
  /** For PostgreSQL's programs. They get nothing else from the caller. */
  env: NodeJS.ProcessEnv;
  /** Start an application process. On macOS and Linux, Ctrl-C then only reaches the launcher. */
  background: { detached?: boolean; windowsHide?: boolean };
  /** Shown before a database is created. */
  patience: string;
  program(name: string): string;
  /** Whether this account owns a file or directory, with exactly this mode. */
  isPrivate(stat: fs.Stats, mode: number): boolean;
  /** Whether this account owns it and nobody else has any of these permissions. */
  isTrusted(stat: fs.Stats, others: number): boolean;
  /** Refuse a directory that other accounts can open, where its mode does not tell. */
  checkAccess(path: string, options?: { recursive: boolean }): void;
  locales: string[];
  hasLocale(name: string): boolean;
  /** Whether a recorded application process may still run. */
  alive(pid: number): boolean;
  rename(from: string, to: string): Promise<void>;
  /** Whether a database URL can be the one of a managed server. */
  isManaged(url: URL): boolean;
}

const posixEnv = { NODE_ENV, PATH: '/usr/bin:/bin', LC_ALL: 'C' };
const posix: Platform = {
  env: posixEnv,
  background: { detached: true },
  patience: '',
  program: (name) => name,
  isPrivate: (stat, mode) => stat.uid === process.getuid?.() && (stat.mode & 0o7777) === mode,
  isTrusted: (stat, others) => stat.uid === process.getuid?.() && !(stat.mode & others),
  checkAccess() {},
  locales: ['en_US.UTF-8', 'en_US.utf8', 'C.UTF-8', 'C.utf8'],
  hasLocale(name) {
    const charmap = execFileSync('/usr/bin/locale', ['charmap'], {
      env: { ...posixEnv, LC_ALL: name },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return charmap.trim() === 'UTF-8';
  },
  alive: (pid) => running(pid),
  rename: async (from, to) => fs.renameSync(from, to),
  isManaged: (url) => !!url.searchParams.get('host')?.startsWith('/'),
};

const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
// Node itself passes on what every Windows program needs, such as SystemRoot and TEMP.
const windowsEnv = { NODE_ENV, PATH: system32, LC_ALL: 'C' };
/** Run a program that is part of Windows. */
export const tool = (name: string, args: string[]) =>
  execFileSync(join(system32, name + '.exe'), args, {
    env: windowsEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
let account: string | undefined;

/** The accounts besides this one, the system and its administrators that an ACL lets in. */
export function strangers(acl: string, self: string) {
  // ALL APPLICATION PACKAGES and single apps (S-1-15) only narrow what their own user may do.
  const known = [self, 'SY', 'BA', 'LA', 'DA', 'CO', 'OW', 'AC'];
  const allowed = [...acl.matchAll(/\((?:A|OA|XA|ZA);[^;]*;[^;]*;[^;]*;[^;]*;([^;)]+)/g)];
  return allowed
    .map(([, sid]) => sid)
    .filter((sid) => !known.includes(sid) && !sid.startsWith('S-1-15-'));
}

const windows: Platform = {
  env: windowsEnv,
  // It shares the launcher's console, and Ctrl-C, because it writes its log there. A detached
  // process has no console, so its children would open windows.
  background: { windowsHide: true },
  // Antivirus software checks each of the thousand files of a new database.
  patience: ' The first start on Windows can take a minute or two.',
  program: (name) => name + '.exe',
  // Windows reports neither owner nor permissions here. checkAccess reads the real ones.
  isPrivate: () => true,
  isTrusted: () => true,
  checkAccess(path, { recursive } = { recursive: false }) {
    const work = fs.mkdtempSync(join(tmpdir(), 'oma-acl-'));
    try {
      // Saved descriptors are the same in every display language.
      const saved = join(work, 'acl');
      tool('icacls', [path, '/save', saved, '/q', ...(recursive ? ['/t'] : [])]);
      const acls = fs
        .readFileSync(saved, 'utf16le')
        .split(/\r?\n/)
        .filter((line) => line.startsWith('D:'));
      account ??= tool('whoami', ['/user', '/fo', 'csv', '/nh']).match(/S-1-[\d-]+(?="?\s*$)/)?.[0];
      if (!account || !acls.length) throw new Error('Cannot read the permissions of ' + path);
      const self = account;
      if (acls.some((acl) => !acl.includes('(') || strangers(acl, self).length))
        throw new Error(
          `Other accounts of this computer can open ${path}. Keep the local database in your own ` +
            `user folder, or make that folder private with: icacls "${path}" /inheritance:r ` +
            `/grant:r "*${self}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"`,
        );
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  },
  // Part of Windows since version 1803. A new database tests how it matches text.
  locales: ['en_US.UTF-8'],
  hasLocale: () => true,
  alive(pid) {
    // Processes of other accounts cannot be ours.
    if (!running(pid, ['ESRCH', 'EPERM'])) return false;
    // Windows soon gives the number of an ended process to another one. Ours are all Node.
    try {
      const row = tool('tasklist', ['/fi', 'PID eq ' + pid, '/fo', 'csv', '/nh']);
      return row.toLowerCase().includes(`"${basename(process.execPath).toLowerCase()}"`);
    } catch {
      return true;
    }
  },
  async rename(from, to) {
    // Antivirus software may still have a new file open.
    for (const deadline = Date.now() + 10_000; ; ) {
      try {
        return fs.renameSync(from, to);
      } catch (e) {
        const { code = '' } = e as NodeJS.ErrnoException;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || Date.now() > deadline) throw e;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  },
  isManaged: (url) => url.hostname === '127.0.0.1',
};

export const platform = process.platform === 'win32' ? windows : posix;
