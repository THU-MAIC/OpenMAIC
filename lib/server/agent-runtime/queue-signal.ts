import { createLogger } from '@/lib/logger';

import { agentRuntimeConfig } from './config';

const log = createLogger('AgentQueueSignal');

interface ClusterCapacityReader {
  clusterCapacity(staleBefore: number): Promise<{ freeSlots: number }>;
}

/**
 * The cluster-wide queue-wait word for a queued session: `true` means every
 * claimable runner slot of the deployment is busy, so the request genuinely
 * sits in the queue behind work — work of other owners on a shared runner
 * included, which the owner-scoped session list its rail reads never shows
 * (#2557). Capacity is cluster-wide because the claim loop is: the runner that
 * takes the next queued session may be another replica, so each live
 * replica's heartbeat speaks for its own slots (see `startAgentRunner`) and a
 * single instance's cap answers the wrong question. `freeSlots > 0` means the
 * next scan (~1 s) picks the request up and no wait is owed.
 *
 * Advisory by design: a capacity read that fails reads as "no wait" — the
 * preview falls back to the rail's own word, and the runner's claim scan does
 * not depend on this signal at all.
 */
export async function sessionQueueWait(
  store: ClusterCapacityReader,
  now: number = Date.now(),
): Promise<boolean> {
  try {
    const capacity = await store.clusterCapacity(now - agentRuntimeConfig.leaseTtlMs);
    return capacity.freeSlots <= 0;
  } catch (error) {
    log.warn('cluster capacity read failed; reporting no queue wait', error);
    return false;
  }
}
