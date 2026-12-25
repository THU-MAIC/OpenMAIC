/**
 * Whether an owner is an identity that is over: an anonymous one whose work a
 * claim moved to an account (`lib/persistence/owner-merges.ts`). Its writes are
 * refused in their own transactions; this is for what only reads, such as a
 * stream, which would otherwise go on under an owner that has nothing left.
 *
 * It covers every owner id the auth methods describe as anonymous, a host's own
 * included. For any other the answer is no, without a query.
 */
import { createLogger } from '@/lib/logger';

const log = createLogger('OwnerIdentity');

/**
 * True only when the claim is on record. A lookup that fails says nothing about
 * the identity, so it is logged and the owner counts as current.
 */
export async function isOwnerKnownRetired(ownerId: string): Promise<boolean> {
  try {
    const { isRetiredStoredOwner } = await import('@/lib/persistence/owner-merges');
    return await isRetiredStoredOwner(ownerId);
  } catch (error) {
    log.warn('Could not look up whether an owner was claimed; it counts as current', error);
    return false;
  }
}
