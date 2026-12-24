import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  statfs,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { AssetByteStore } from '@openmaic/storage/asset/pg';
import { SandboxError } from '@/lib/sandbox/errors';

type Hash = Parameters<AssetByteStore['write']>[0];
const NAMESPACE = /^(?:[A-Za-z0-9_-]+\/)+$/;
const HASH = /^sha256-[a-f0-9]{64}$/;
/** PostgreSQL shares this disk and stops when it is full, so keep the launcher's reserve. */
const RESERVE_BYTES = 64 * 1024 ** 2;

function unsafe(): never {
  throw new SandboxError(
    'ASSET_STORAGE_PERMISSION',
    503,
    'Check the ownership and permissions of the local checkpoint directory. Do not use links.',
  );
}
function diskFull(): never {
  throw new SandboxError(
    'SANDBOX_STORAGE_LIMIT',
    507,
    'Not enough local disk space for this checkpoint. Free space and retry.',
  );
}
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? '';

/** Only stable categories leave this module: file system messages contain local paths. */
async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (['ENOSPC', 'EDQUOT'].includes(code(error))) diskFull();
    if (['EACCES', 'EPERM', 'EROFS', 'ELOOP', 'ENOTDIR'].includes(code(error))) unsafe();
    if (
      error instanceof SandboxError ||
      ['AbortError', 'TimeoutError'].includes((error as Error)?.name)
    )
      throw error;
    throw Object.assign(new Error('Local checkpoint storage failed.'), {
      code: 'ASSET_STORAGE_UNAVAILABLE',
    });
  }
}

/**
 * Windows reports neither the owner nor the permissions of a file here. The launcher has
 * checked there that no other account can open the instance.
 */
const onWindows = process.platform === 'win32';
const owned = (stat: Stats) => onWindows || stat.uid === process.getuid?.();

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || !owned(stat) || (!onWindows && stat.mode & 0o077)) unsafe();
}

/** A rename or a new directory survives power loss only once its parent is on disk. */
async function syncDirectory(path: string) {
  // Windows cannot flush a directory. NTFS keeps a journal of these changes.
  if (onWindows) return;
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Checkpoint bytes in the `checkpoints` directory of a managed local instance.
 * They live outside PostgreSQL, and a cold backup copies both together. The
 * caller keeps the metadata, the owner check, the quota and the collection.
 */
class LocalCheckpointStore implements AssetByteStore {
  readonly writesOutsideRegistryDatabase = true as const;
  constructor(
    private readonly root: string,
    private readonly prefix = '',
  ) {}

  withPrefix(prefix: string): AssetByteStore {
    if (!NAMESPACE.test(prefix)) throw new Error('Invalid object namespace');
    return new LocalCheckpointStore(this.root, this.prefix + prefix);
  }

  /** Check every level, so neither a link nor another user can redirect an object. */
  private async directory(create = false) {
    if (!this.prefix) throw new Error('Checkpoints require an isolated namespace');
    let path = this.root;
    await privateDirectory(path);
    for (const segment of this.prefix.split('/').slice(0, -1)) {
      const parent = path;
      path = join(path, segment);
      if (create) {
        try {
          await mkdir(path, { mode: 0o700 });
          await syncDirectory(parent);
        } catch (error) {
          if (code(error) !== 'EEXIST') throw error;
        }
      }
      await privateDirectory(path);
    }
    return path;
  }

  write(hash: Hash, bytes: Uint8Array, { signal }: { signal?: AbortSignal } = {}) {
    return guarded(async () => {
      if (hash !== 'sha256-' + createHash('sha256').update(bytes).digest('hex'))
        throw new Error('Checkpoint bytes do not match their hash');
      signal?.throwIfAborted();
      const { bavail, bsize } = await statfs(this.root);
      if (bavail * bsize < bytes.byteLength + RESERVE_BYTES) diskFull();
      const directory = await this.directory(true);
      // The recorded hash also names the partial file, so collection finds it after a crash.
      const partial = join(/* turbopackIgnore: true */ directory, `${hash}.${randomUUID()}`);
      const file = await open(/* turbopackIgnore: true */ partial, 'wx', 0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        signal?.throwIfAborted();
        await rename(partial, join(directory, hash));
      } catch (error) {
        await unlink(partial).catch(() => {});
        throw error;
      }
      await syncDirectory(directory);
    });
  }

  read(hash: Hash) {
    return guarded(async () => {
      if (!HASH.test(hash)) throw new Error('Invalid checkpoint key');
      try {
        const directory = await this.directory();
        const path = join(directory, hash);
        // Only a regular file: `O_NOFOLLOW` does not exist on every system.
        if (!(await lstat(path)).isFile()) unsafe();
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || !owned(stat) || stat.nlink !== 1) unsafe();
          // The caller compares the size and hash with its own record.
          return new Uint8Array(await file.readFile());
        } finally {
          await file.close();
        }
      } catch (error) {
        if (code(error) === 'ENOENT') return null;
        throw error;
      }
    });
  }

  delete(hash: Hash) {
    return guarded(async () => {
      if (!HASH.test(hash)) throw new Error('Invalid checkpoint key');
      try {
        const directory = await this.directory();
        for (const name of await readdir(directory))
          if (name === hash || name.startsWith(hash + '.')) await unlink(join(directory, name));
        await syncDirectory(directory);
        await rmdir(directory);
      } catch (error) {
        // Other chunks of this object remain, or an earlier pass already removed it.
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code(error))) throw error;
      }
    });
  }
}

export async function openLocalCheckpoints(root: string): Promise<AssetByteStore> {
  await guarded(async () => {
    await privateDirectory(root);
    if ((await realpath(root)) !== root) unsafe();
  });
  return new LocalCheckpointStore(root);
}
