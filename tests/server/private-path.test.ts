import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  instanceKey,
  resetInstanceKeyForTests,
  restrictExistingSecretFile,
} from '@/lib/server/secret-box';
import { holdConnectionFile } from '@/runtime/server/connection-file';

const failing = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/server/private-path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/private-path')>();
  return {
    restrictToCurrentAccount: (...args: Parameters<typeof actual.restrictToCurrentAccount>) => {
      if (failing.on) throw new Error('no access list');
      actual.restrictToCurrentAccount(...args);
    },
  };
});

const CONNECTION = {
  version: 1,
  url: 'http://127.0.0.1:9',
  token: 'token',
  pid: process.pid,
  contractVersion: '0',
  startedAt: '',
} as const;

let root: string;
let secret: string;
let connection: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic données '));
  secret = path.join(root, 'instance-secret.key');
  connection = path.join(root, 'runtime', 'connection.json');
  resetInstanceKeyForTests();
});
afterEach(() => {
  failing.on = false;
  resetInstanceKeyForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('when the access list cannot be changed', () => {
  it('writes no token', async () => {
    failing.on = true;
    await expect(holdConnectionFile(connection, CONNECTION)).rejects.toThrow(/cannot be made/);
    expect(fs.existsSync(connection)).toBe(false);
    expect(fs.readdirSync(path.dirname(connection))).toEqual([]);
  });

  it('still opens stored keys', () => {
    const { kid } = instanceKey({}, root);
    failing.on = true;
    resetInstanceKeyForTests();
    restrictExistingSecretFile({}, root);
    expect(instanceKey({}, root).kid).toBe(kid);
  });
});

describe.runIf(process.platform === 'win32')('the access list on Windows', () => {
  const EVERYONE = '*S-1-1-0';
  const icacls = (...args: string[]) => execFileSync('icacls.exe', args, { encoding: 'utf8' });
  /** Who the list names, as security identifiers, and whether it still inherits. */
  function access(target: string) {
    const saved = path.join(os.tmpdir(), `acl-${process.pid}.txt`);
    icacls(target, '/save', saved);
    const sddl = fs.readFileSync(saved, 'utf16le');
    fs.rmSync(saved);
    const entries = [...sddl.matchAll(/\((\w+);(\w*);(\w+);;;([\w-]+)\)/g)];
    return {
      who: entries.map((entry) => entry[4]).sort(),
      inherits: entries.some((entry) => entry[2].includes('ID')) || !/D:P/.test(sddl),
    };
  }
  const only = { who: ['BA', expect.stringMatching(/^S-1-5-21-|^LA$/), 'SY'], inherits: false };

  beforeEach(() => {
    icacls(root, '/grant', `${EVERYONE}:(OI)(CI)M`);
  });

  it('names only this account, the system and the administrators', async () => {
    const held = await holdConnectionFile(connection, CONNECTION);
    instanceKey({}, root);
    expect(access(connection)).toEqual(only);
    expect(access(path.dirname(connection))).toEqual(only);
    expect(access(secret)).toEqual(only);
    held.release();
    expect(fs.existsSync(connection)).toBe(false);
  });

  it('is also set on a file that is already there', () => {
    const { kid } = instanceKey({}, root);
    icacls(secret, '/reset');
    icacls(secret, '/grant', `${EVERYONE}:R`);
    expect(access(secret).who).toContain('WD');
    restrictExistingSecretFile({}, root);
    expect(access(secret)).toEqual(only);
    resetInstanceKeyForTests();
    expect(instanceKey({}, root).kid).toBe(kid);
  });
});
