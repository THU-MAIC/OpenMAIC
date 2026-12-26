'use client';

import { useEffect } from 'react';
import { toast } from 'sonner';

import { useAccessCodeGateOpen } from '@/components/access-code-guard';
import { useI18n } from '@/lib/hooks/use-i18n';
import { hostErrorText } from '@/lib/i18n/error-text';
import { followOwnerSettings, type OwnerResource } from '@/lib/owner-settings';
import { useSettingsStore } from '@/lib/store/settings';
import { useUserProfileStore } from '@/lib/store/user-profile';

const TOAST_ID = 'owner-settings-unsaved';

/** The toast's text, rendered inside the toaster so it follows the language. */
function UnsavedText() {
  const { t } = useI18n();
  return <>{t('settings.changesNotSaved')}</>;
}

/** The host's own sentence for the refusal, if it gave one. */
function RefusalText({ code }: { code: string }) {
  const { t } = useI18n();
  return <>{hostErrorText(t, code)}</>;
}

/** Runs `then` once the store has loaded what this browser keeps. */
function whenHydrated(
  persist: (typeof useSettingsStore | typeof useUserProfileStore)['persist'],
  then: () => void,
): () => void {
  if (!persist.hasHydrated()) return persist.onFinishHydration(then);
  then();
  return () => {};
}

/**
 * Keeps the learner's profile and settings the same as the owner's on the
 * server, and says so while a change is not saved there. Renders nothing: the
 * page is first painted with this browser's copy, as before.
 */
export function OwnerSettingsInit() {
  const gateOpen = useAccessCodeGateOpen();

  useEffect(() => {
    if (!gateOpen) return;
    const unsaved = new Set<OwnerResource>();
    let stop: (() => void) | undefined;
    const start = () => {
      if (stop || !useSettingsStore.persist.hasHydrated()) return;
      if (!useUserProfileStore.persist.hasHydrated()) return;
      stop = followOwnerSettings((resource, isUnsaved, code) => {
        if (isUnsaved) {
          unsaved.add(resource);
          toast.error(<UnsavedText />, {
            id: TOAST_ID,
            duration: Infinity,
            closeButton: true,
            description: code ? <RefusalText code={code} /> : undefined,
          });
        } else if (unsaved.delete(resource) && unsaved.size === 0) {
          toast.dismiss(TOAST_ID);
        }
      });
    };
    const waits = [
      whenHydrated(useSettingsStore.persist, start),
      whenHydrated(useUserProfileStore.persist, start),
    ];
    return () => {
      waits.forEach((cancel) => cancel());
      stop?.();
    };
  }, [gateOpen]);

  return null;
}
