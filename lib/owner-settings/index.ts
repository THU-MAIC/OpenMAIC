/**
 * The owner's profile and preferences in this page: read when it opens, saved
 * when they change, and followed when another tab or device changes them.
 */
import { deviceOwnerKey } from '@/lib/device-storage/owner-key';
import { watchOwnerNotifications } from '@/lib/owner-notifications-client';

import { preferencesStore, profileStore } from './stores';
import { syncOwnerValues } from './sync';

export type OwnerResource = 'profile' | 'preferences';

/** Start once both stores have loaded what this browser keeps. Answers how to stop. */
export function followOwnerSettings(
  onUnsaved: (resource: OwnerResource, unsaved: boolean, code?: string) => void,
): () => void {
  const open = () => {
    let watch: ReturnType<typeof watchOwnerNotifications> | undefined;
    let closed = false;
    const announced = () => {
      // An owner without these on the server has nothing to be told.
      if (closed) return;
      watch ??= watchOwnerNotifications({
        onCaughtUp: () => Object.values(syncs).forEach((sync) => sync.refresh()),
        onChange: ({ type }, seq) => {
          if (type === 'profile' || type === 'preferences') syncs[type].refresh(seq);
        },
      });
    };
    const options = (resource: OwnerResource) => ({
      owner: deviceOwnerKey,
      onSaved: announced,
      onUnsaved: (unsaved: boolean, code?: string) => onUnsaved(resource, unsaved, code),
    });
    const syncs = {
      profile: syncOwnerValues(profileStore, options('profile')),
      preferences: syncOwnerValues(preferencesStore, options('preferences')),
    };
    return {
      syncs: Object.values(syncs),
      close: () => {
        closed = true;
        watch?.close();
        Object.values(syncs).forEach((sync) => sync.close());
      },
    };
  };

  let stopped = false;
  let page = open();
  const onVisibility = () => {
    // Nothing tells a silent stream from a dead one, so a page someone comes
    // back to reads once more.
    const hidden = document.visibilityState === 'hidden';
    page.syncs.forEach((sync) => (hidden ? sync.flush() : sync.refresh()));
  };
  const onOwnerChange = () => {
    page.close();
    profileStore.reset();
    preferencesStore.reset();
    onUnsaved('profile', false);
    onUnsaved('preferences', false);
    // After every other listener has forgotten the previous owner too.
    queueMicrotask(() => {
      if (!stopped) page = open();
    });
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('auth-change', onOwnerChange);
  return () => {
    stopped = true;
    page.close();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('auth-change', onOwnerChange);
  };
}
