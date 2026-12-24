/**
 * Removes uploads that were never completed, and the stored originals of
 * deleted materials from before the asset pool. Runs hourly, wherever uploads
 * are served.
 */
import { createLogger } from '@/lib/logger';
import { sweepUnusedOwnerMaterials } from '@/lib/persistence/owner-materials';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

import { deleteMaterialObjects, getMaterialByteStore } from './bytes';
import { unusedMaterialTtlMs } from './limits';

const log = createLogger('MaterialCleanup');

const INTERVAL_MS = 60 * 60 * 1000;

/** One pass, with this deployment's TTL. */
export async function sweepUnusedOwnerMaterialsNow(): Promise<{ marked: number; removed: number }> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const swept = await sweepUnusedOwnerMaterials(pool, {
    untouchedBefore: Date.now() - unusedMaterialTtlMs(),
    deleteObjects: (ossKey) => deleteMaterialObjects(getMaterialByteStore(), ossKey),
  });
  if (swept.marked > 0 || swept.removed > 0) {
    log.info(`swept ${swept.marked} unused material(s), removed ${swept.removed}`);
  }
  return swept;
}

export function startMaterialCleanup(): { stop(): Promise<void> } {
  const sweep = () =>
    void sweepUnusedOwnerMaterialsNow().catch((error) =>
      log.warn('unused material sweep failed', error),
    );
  const timer = setInterval(sweep, INTERVAL_MS);
  timer.unref?.();
  sweep();
  return { stop: async () => clearInterval(timer) };
}
