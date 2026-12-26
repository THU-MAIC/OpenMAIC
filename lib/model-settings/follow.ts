/**
 * Follows the changes of the model settings made in other tabs and on other
 * devices, through the page's notification stream. Only while the page is
 * visible and holds settings: a stream is one of the browser's few
 * connections, and a page that is shown again reads them when it catches up.
 */
import {
  watchOwnerNotifications,
  type OwnerNotificationsWatch,
} from '@/lib/owner-notifications-client';

import type { ModelSettingsClient } from './client';

export function followModelSettings(
  client: ModelSettingsClient,
  watch: typeof watchOwnerNotifications = watchOwnerNotifications,
): () => void {
  let notifications: OwnerNotificationsWatch | null = null;
  const read = () => void client.load({ fresh: true });
  const close = () => {
    notifications?.close();
    notifications = null;
  };
  const settle = () => {
    const wanted = document.visibilityState === 'visible' && client.getState().view !== null;
    if (!wanted) return close();
    notifications ??= watch({
      onCaughtUp: read,
      onChange: ({ type }, seq) => {
        // A change of this page has been read already.
        if (type === 'model-settings' && seq > (client.getState().view?.revision ?? 0)) read();
      },
    });
  };
  const unsubscribe = client.subscribe(settle);
  document.addEventListener('visibilitychange', settle);
  settle();
  return () => {
    unsubscribe();
    document.removeEventListener('visibilitychange', settle);
    close();
  };
}
