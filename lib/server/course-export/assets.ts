/** The media of a course, as the owner of the export may read it. */
import { AssetNotFoundError, toAssetId, type AssetPrincipal } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { assetPrincipalForOwner, createOwnerAssetStore } from '@/lib/persistence/owner-assets';
import { canonicalizeOwner } from '@/lib/persistence/owner-merges';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

export interface CourseAssets {
  /** The type and size of an asset, or null when there is none to read. */
  identify(ref: string): Promise<{ mime: string; bytes: number } | null>;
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
      return found && { mime: found.mime, bytes: found.byteLength };
    },
    async read(ref) {
      return (
        (await find(ref, (store, principal, id) => store.resolve(principal, id)))?.bytes ?? null
      );
    },
  };
}
