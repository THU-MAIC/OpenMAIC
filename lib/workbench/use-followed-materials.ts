import { useEffect, useEffectEvent } from 'react';

import { watchOwnerNotifications } from '@/lib/owner-notifications-client';
import type { MaterialSnapshot } from '@/runtime/contract/generated/sdk';

import { fetchMaterialSnapshot } from './material-library-client';

/** How often the materials are read although nothing was announced. */
export const MATERIAL_RECONCILE_MS = 30_000;

/**
 * Follow the materials attached to a composer: each is read when it joins and
 * whenever a change of it is announced, and all of them every 30 seconds in
 * case an announcement was missed. `null`: it is no longer in the library. A
 * failed read is left to the next one.
 */
export function useFollowedMaterials(
  ids: readonly string[],
  onRead: (id: string, material: MaterialSnapshot | null) => void,
): void {
  const answer = useEffectEvent(onRead);
  const key = [...new Set(ids)].sort().join(',');
  useEffect(() => {
    if (!key) return;
    // The last read of each: an answer that was overtaken says nothing.
    const reads = new Map(key.split(',').map((id) => [id, 0]));
    const read = (id: string) => {
      const turn = reads.get(id)! + 1;
      reads.set(id, turn);
      fetchMaterialSnapshot(id).then(
        (material) => reads.get(id) === turn && answer(id, material),
        () => undefined,
      );
    };
    const readAll = () => [...reads.keys()].forEach(read);
    const notifications = watchOwnerNotifications({
      onCaughtUp: readAll,
      onChange: ({ type, id }) => {
        if (type === 'material' && reads.has(id)) read(id);
      },
    });
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') readAll();
    }, MATERIAL_RECONCILE_MS);
    return () => {
      clearInterval(timer);
      notifications.close();
      reads.clear();
    };
  }, [key]);
}
