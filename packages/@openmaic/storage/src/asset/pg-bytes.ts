/**
 * PostgreSQL byte storage for the server asset registry.
 *
 * Asset bytes stored here flow through PostgreSQL's write-ahead log, replicas,
 * and backups. Deployments should size their asset limit with that replication
 * and backup volume in mind.
 */
import type { ContentHash } from './blob.js';
import type { AssetByteStore } from './byte-store.js';
import type { Queryable } from '../runtime/pg.js';

function byteStoreFailure(operation: string): Error {
  return new Error(`@openmaic/storage: PostgreSQL asset byte ${operation} failed`);
}

interface ByteRow extends Record<string, unknown> {
  bytes: Uint8Array | ArrayBuffer | null;
}

function asUint8Array(value: Uint8Array | ArrayBuffer): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  return new Uint8Array(value.slice(0));
}

/** The most of a value one query reads, see {@link PgAssetByteStore.readWith}. */
const READ_SLICE_BYTES = 8 * 1024 * 1024;

interface SliceRow extends ByteRow {
  size: number;
  version: string;
}

/** The namespace shape the S3 layer accepts too: one or more `segment/`. */
const NAMESPACE = /^(?:[A-Za-z0-9_-]+\/)+$/;

/**
 * One isolated namespace of `asset_prefixed_bytes`, from
 * {@link PgAssetByteStore.withPrefix}. Every statement names its prefix, so
 * it cannot read, write or delete a key of another namespace, and it never
 * touches `asset_blobs`.
 *
 * Its bytes live in the registry's own database, so it does not declare
 * `writesOutsideRegistryDatabase`. Nothing calls it inside a registry
 * transaction: its consumer keeps its own metadata.
 */
class PgPrefixedByteStore implements AssetByteStore {
  constructor(
    private readonly queryable: Queryable,
    private readonly prefix: string,
  ) {
    if (!NAMESPACE.test(prefix)) throw new Error('Invalid object namespace');
  }

  withPrefix(prefix: string): AssetByteStore {
    if (!prefix) throw new Error('An isolated namespace must not be empty');
    return new PgPrefixedByteStore(this.queryable, this.prefix + prefix);
  }

  async write(hash: ContentHash, bytes: Uint8Array): Promise<void> {
    try {
      await this.queryable.query(
        `INSERT INTO asset_prefixed_bytes (prefix, key, bytes) VALUES ($1, $2, $3)
         ON CONFLICT (prefix, key) DO UPDATE SET bytes = EXCLUDED.bytes`,
        [this.prefix, hash, bytes],
      );
    } catch {
      throw byteStoreFailure('write');
    }
  }

  async read(hash: ContentHash): Promise<Uint8Array | null> {
    let result: { rows: ByteRow[] };
    try {
      result = await this.queryable.query<ByteRow>(
        'SELECT bytes FROM asset_prefixed_bytes WHERE prefix = $1 AND key = $2',
        [this.prefix, hash],
      );
    } catch {
      throw byteStoreFailure('read');
    }
    const bytes = result.rows[0]?.bytes;
    return bytes === undefined || bytes === null ? null : asUint8Array(bytes);
  }

  async delete(hash: ContentHash): Promise<void> {
    try {
      await this.queryable.query(
        'DELETE FROM asset_prefixed_bytes WHERE prefix = $1 AND key = $2',
        [this.prefix, hash],
      );
    } catch {
      throw byteStoreFailure('delete');
    }
  }
}

export class PgAssetByteStore implements AssetByteStore {
  constructor(private readonly queryable: Queryable) {}

  /**
   * An isolated namespace in `asset_prefixed_bytes` (asset migration v5),
   * never in `asset_blobs`: an unreferenced `asset_blobs` row is the
   * collector's to reclaim. The namespace's consumer records its keys and
   * deletes them; nothing here expires them.
   *
   * This layer still does not declare `writesOutsideRegistryDatabase`, so a
   * consumer that requires bytes outside the registry database (sandbox
   * checkpoints) stays off on it.
   */
  withPrefix(prefix: string): AssetByteStore {
    if (!prefix) throw new Error('An isolated namespace must not be empty');
    return new PgPrefixedByteStore(this.queryable, prefix);
  }

  async write(hash: ContentHash, bytes: Uint8Array): Promise<void> {
    try {
      await this.queryable.query(
        `INSERT INTO asset_blobs (content_hash, byte_size, bytes, unreferenced_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (content_hash) DO UPDATE
           SET byte_size = EXCLUDED.byte_size,
               bytes = EXCLUDED.bytes,
               unreferenced_at = now()`,
        [hash, bytes.byteLength, bytes],
      );
    } catch {
      throw byteStoreFailure('write');
    }
  }

  /**
   * Use a transaction-pinned queryable for the registry's coordinated rewrite.
   * This is an implementation hook, not an additional byte-store capability.
   */
  async writeWith(queryable: Queryable, hash: ContentHash, bytes: Uint8Array): Promise<void> {
    await queryable.query(
      `UPDATE asset_blobs
          SET byte_size = $2,
              bytes = $3
        WHERE content_hash = $1`,
      [hash, bytes.byteLength, bytes],
    );
  }

  async read(hash: ContentHash): Promise<Uint8Array | null> {
    try {
      return await this.readWith(this.queryable, hash);
    } catch {
      throw byteStoreFailure('read');
    }
  }

  /**
   * Use a transaction-pinned queryable when the registry resolves an entry.
   *
   * The server sends a `bytea` as text, two characters a byte, and the client
   * holds a whole row before it decodes it, so reading a value at once takes
   * several times its size in memory. A value of one slice or less is still one
   * query.
   *
   * The registry holds the row's lock, so nothing changes between two slices.
   * Without it, bytes that are cleared meanwhile are a miss, and a row that is
   * written meanwhile fails the read: slices of two versions are never joined.
   */
  async readWith(queryable: Queryable, hash: ContentHash): Promise<Uint8Array | null> {
    let value: Uint8Array | undefined;
    let version: string | undefined;
    let offset = 0;
    do {
      const { rows } = await queryable.query<SliceRow>(
        `SELECT octet_length(bytes) AS size, xmin::text AS version,
                substring(bytes FROM $2 FOR $3) AS bytes
           FROM asset_blobs WHERE content_hash = $1`,
        [hash, offset + 1, READ_SLICE_BYTES],
      );
      const slice = rows[0];
      if (!slice?.bytes) return null;
      value ??= new Uint8Array(slice.size);
      version ??= slice.version;
      if (slice.version !== version) throw new Error('The bytes were written during the read');
      value.set(asUint8Array(slice.bytes), offset);
      offset += READ_SLICE_BYTES;
    } while (offset < value.byteLength);
    return value;
  }

  async delete(hash: ContentHash): Promise<void> {
    try {
      await this.deleteWith(this.queryable, hash);
    } catch {
      throw byteStoreFailure('delete');
    }
  }

  /** Use the collector's transaction-pinned queryable for byte clearing. */
  async deleteWith(queryable: Queryable, hash: ContentHash): Promise<void> {
    await queryable.query('UPDATE asset_blobs SET bytes = NULL WHERE content_hash = $1', [hash]);
  }
}

export type { AssetByteStore } from './byte-store.js';
export type { Queryable } from '../runtime/pg.js';
