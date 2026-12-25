/**
 * The course ids a host {@link LibraryProvider} chooses. Which of them are
 * listed and read, and as what, is decided by `lib/server/courses/access.ts`.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { LibraryProvider } from '@/lib/server/persistence-hooks/types';

/**
 * The most ids one listing may name. The provider answers them all at once, and
 * they travel as one query parameter, so an unbounded provider answer is a
 * memory problem rather than a library. A provider over the limit is a host
 * bug and answers `500`.
 */
export const MAX_LIBRARY_STAGE_IDS = 5000;

/** The ids a provider lists for `principal`, checked but not yet filtered to what may be read. */
export async function libraryStageIds(options: {
  provider: LibraryProvider;
  principal: OwnerPrincipal;
  queryable: Queryable;
  ownedStageIds: () => Promise<string[]>;
}): Promise<string[]> {
  const { provider, principal, queryable, ownedStageIds } = options;
  const ids: unknown = await provider.list({ principal, queryable, ownedStageIds });
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
    // A host bug: surfaces as a 500 rather than a silently partial library.
    throw new Error(`Library provider ${provider.name} must resolve an array of stage ids`);
  }
  if (ids.length > MAX_LIBRARY_STAGE_IDS) {
    throw new Error(
      `Library provider ${provider.name} returned ${ids.length} stage ids; the limit is ${MAX_LIBRARY_STAGE_IDS}`,
    );
  }
  return ids as string[];
}
