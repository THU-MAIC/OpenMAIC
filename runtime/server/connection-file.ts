/**
 * The connection file: how a client on this machine finds the runtime and
 * proves it may act as the owner of this installation. Holds the local token,
 * so it is written readable by its owner only (0600), replaced atomically,
 * and removed when the process that wrote it exits.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ConnectionFile } from '@/runtime/contract';

export function writeConnectionFile(file: string, contents: ConnectionFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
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

/**
 * Remove the file if it still holds `token`: a runtime started after this one
 * may have replaced it, and its file must stay. Synchronous, for an `exit`
 * handler.
 */
export function removeConnectionFile(file: string, token: string): void {
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown };
    if (current.token === token) fs.rmSync(file, { force: true });
  } catch {
    // Already gone, or not ours to judge.
  }
}
