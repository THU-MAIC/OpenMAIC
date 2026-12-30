import { getConfiguredMaterialByteStore } from '../persistence-hooks/registry';
import { serverDataRoot } from '../runtime/data-root';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type MaterialByteInput = Buffer | Uint8Array | Readable | ReadableStream<Uint8Array>;

/**
 * Where the files of materials outside the asset pool are kept, by path-like
 * key: the originals and extraction results of materials uploaded before the
 * pool, and what a conversation collects. A host may bring its own
 * (`configureMaterialByteStore`, `lib/server/persistence-hooks/`).
 */
export interface MaterialByteStore {
  put(key: string, body: MaterialByteInput, mime?: string): Promise<void>;
  /** Rejects when there is no such object. */
  get(key: string): Promise<Buffer>;
  /** Resolves when the object is gone, also when there was none. */
  delete(key: string): Promise<void>;
  /** Delete every object whose key starts with `prefix` (a `/`-terminated folder). */
  deletePrefix(prefix: string): Promise<void>;
}

function nodeReadable(body: MaterialByteInput): Readable {
  if (body instanceof Readable) return body;
  if (body instanceof ReadableStream) return Readable.fromWeb(body as never);
  return Readable.from(body);
}

function safeLocalPath(root: string, key: string): string {
  const path = resolve(root, key);
  if (path !== root && !path.startsWith(`${root}${sep}`)) {
    throw new Error(`invalid material object key: ${key}`);
  }
  return path;
}

/** Local/self-hosted material byte storage, rooted under the runtime data directory. */
export class LocalMaterialByteStore implements MaterialByteStore {
  private readonly root: string;

  constructor(root: string = serverDataRoot()) {
    this.root = resolve(/* turbopackIgnore: true */ root);
  }

  /** Written to a temporary file and renamed into place: a reader never sees a torn object. */
  async put(key: string, body: MaterialByteInput, _mime?: string): Promise<void> {
    const path = safeLocalPath(this.root, key);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await pipeline(nodeReadable(body), createWriteStream(temporary));
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async get(key: string): Promise<Buffer> {
    return readFile(safeLocalPath(this.root, key));
  }

  async delete(key: string): Promise<void> {
    await rm(safeLocalPath(this.root, key), { force: true });
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (!prefix.endsWith('/')) throw new Error(`invalid material object prefix: ${prefix}`);
    await rm(safeLocalPath(this.root, prefix.slice(0, -1)), { force: true, recursive: true });
  }
}

let sharedStore: MaterialByteStore | null = null;

export function getMaterialByteStore(): MaterialByteStore {
  sharedStore ??= getConfiguredMaterialByteStore() ?? new LocalMaterialByteStore();
  return sharedStore;
}

export function setMaterialByteStoreForTests(store: MaterialByteStore | null): void {
  sharedStore = store;
}

/** The folder holding a material's extraction results in the older format, next to its bytes. */
export function materialExtractionResultPrefix(ossKey: string): string {
  return `${ossKey}.extraction/`;
}

/**
 * Delete a material's objects: its extraction results and its bytes. Resolves
 * once they are gone or confirmed absent; throws to keep the material's row
 * (the pointer to them) for the next pass.
 */
export async function deleteMaterialObjects(
  store: MaterialByteStore,
  ossKey: string,
): Promise<void> {
  await store.deletePrefix(materialExtractionResultPrefix(ossKey));
  await store.delete(ossKey);
}
