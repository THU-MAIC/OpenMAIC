/** Programs that are part of Windows, and the access lists of files read with them. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
// Node itself passes on what every Windows program needs, such as SystemRoot and TEMP.
export const windowsEnv = { NODE_ENV: process.env.NODE_ENV, PATH: system32, LC_ALL: 'C' };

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
function strangers(acl: string, self: string) {
  // ALL APPLICATION PACKAGES and single apps (S-1-15) only narrow what their own user may do.
  const known = [self, 'SY', 'BA', 'LA', 'DA', 'CO', 'OW', 'AC'];
  const allowed = [...acl.matchAll(/\((?:A|OA|XA|ZA);[^;]*;[^;]*;[^;]*;[^;]*;([^;)]+)/g)];
  return allowed
    .map(([, sid]) => sid)
    .filter((sid) => !known.includes(sid) && !sid.startsWith('S-1-15-'));
}

/** Refuse what other accounts can open. Takes `*` as a name. */
export function checkAccess(path: string, { recursive } = { recursive: false }) {
  const work = fs.mkdtempSync(join(tmpdir(), 'oma-acl-'));
  try {
    // Saved descriptors are the same in every display language. Each follows its file's name.
    const saved = join(work, 'acl');
    tool('icacls', [path, '/save', saved, '/q', ...(recursive ? ['/t'] : [])]);
    const lines = fs
      .readFileSync(saved, 'utf16le')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/);
    account ??= tool('whoami', ['/user', '/fo', 'csv', '/nh']).match(/S-1-[\d-]+(?="?\s*$)/)?.[0];
    const self = account;
    if (!self || !lines.some((line) => line.startsWith('D:')))
      throw new Error('Cannot read the permissions of ' + path);
    const open = lines.findIndex(
      (line) => line.startsWith('D:') && (!line.includes('(') || strangers(line, self).length),
    );
    if (open < 0) return;
    const file = join(dirname(path), lines[open - 1]);
    const rights = fs.lstatSync(file).isDirectory() ? '(OI)(CI)F' : 'F';
    throw new Error(
      `Other accounts of this computer can open ${file}. Make it private with these commands:\n` +
        `icacls "${file}" /reset\n` +
        `icacls "${file}" /inheritance:r /grant:r "*${self}:${rights}" "*S-1-5-18:${rights}"`,
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
