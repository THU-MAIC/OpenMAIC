/** The media of a course, as the owner of the export may read it. */
import { AssetNotFoundError, toAssetId, type AssetPrincipal } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { hasExplicitAssetByteStore } from '@/lib/persistence/asset-byte-store';
import { assetPrincipalForOwner, createOwnerAssetStore } from '@/lib/persistence/owner-assets';
import { canonicalizeOwner } from '@/lib/persistence/owner-merges';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

export interface CourseAssets {
  /** The type and size of an asset, or null when there is none to read. */
  identify(ref: string): Promise<{
    mime: string;
    bytes: number;
    stream?: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  } | null>;
  read(ref: string): Promise<Uint8Array | null>;
}

export async function courseAssets(ownerId: string): Promise<CourseAssets> {
  const { assetStore, pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  type Store = ReturnType<typeof createOwnerAssetStore>;
  type Ref = ReturnType<typeof toAssetId>;
  let reader = ownerId;
  async function find<T>(
    ref: string,
    read: (store: Store, principal: AssetPrincipal, id: Ref) => Promise<T | null>,
  ): Promise<T | null> {
    for (;;) {
      try {
        const store = createOwnerAssetStore(assetStore, { ownerId: reader, queryable: pool });
        const found = await read(store, assetPrincipalForOwner(reader), toAssetId(ref));
        if (found) return found;
      } catch (error) {
        if (!(error instanceof AssetNotFoundError)) throw error;
      }
      // A visitor who signed in meanwhile took the assets along.
      const now = await canonicalizeOwner(pool as unknown as Queryable, reader);
      if (now === reader) return null;
      reader = now;
    }
  }
  return {
    async identify(ref) {
      const found = await find(ref, (store, principal, id) => store.identify(principal, id));
      if (!found) return null;
      const { mime, byteLength: bytes, revision } = found;
      if (hasExplicitAssetByteStore()) return { mime, bytes, stream: objectStream };
      async function* objectStream(signal: AbortSignal) {
        // Only the configured byte store supplies this URL, never the course.
        const signed = await find(
          ref,
          async (store, principal, id) =>
            (await store.resolveIndirect?.(principal, id, {
              label: () => ({ contentType: 'application/octet-stream' }),
              cacheControl: 'no-store',
              expiresInSeconds: 60,
            })) ?? null,
        );
        if (!signed) {
          // Custom byte stores without signed reads expose only whole objects.
          const file = await find(ref, (store, principal, id) => store.resolve(principal, id));
          if (!file || file.revision !== revision)
            throw new Error('The media changed during export');
          yield file.bytes;
          return;
        }
        if (signed.revision !== revision) throw new Error('The media changed during export');
        const response = await fetch(signed.url, { signal, redirect: 'error' });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error('Could not read the media');
        }
        let received = 0;
        const body = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await body.read();
            if (done) break;
            received += value.byteLength;
            if (received > bytes) throw new Error('The media grew during export');
            yield value;
          }
        } finally {
          await body.cancel();
        }
        if (received !== bytes) throw new Error('Incomplete media during export');
      }
      // Only the built-in database store keeps the payload in asset_blobs.
      // Read the exact entry revision authorized by the owner store above.
      async function* stream(signal: AbortSignal) {
        const chunkSize = 1024 * 1024;
        for (let offset = 0; offset < bytes; offset += chunkSize) {
          signal.throwIfAborted();
          const { rows } = await pool.query<{ chunk: Buffer }>(
            `SELECT substring(b.bytes FROM $3 FOR $4) AS chunk
             FROM asset_entries e JOIN asset_blobs b USING (content_hash)
             WHERE e.id = $1 AND e.revision = $2`,
            [ref, revision, offset + 1, chunkSize],
          );
          const row = rows[0];
          if (!row || row.chunk?.length !== Math.min(chunkSize, bytes - offset)) {
            throw new Error('The media changed during export');
          }
          yield row.chunk;
        }
      }
      return { mime, bytes, stream };
    },
    async read(ref) {
      return (
        (await find(ref, (store, principal, id) => store.resolve(principal, id)))?.bytes ?? null
      );
    },
  };
}
