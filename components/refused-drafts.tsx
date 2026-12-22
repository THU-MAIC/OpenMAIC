'use client';

import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  draftFile,
  getRefusedDrafts,
  subscribeRefusedDrafts,
} from '@/lib/persistence/refused-drafts';

/** Lives above the course switcher. A normal ZIP export needs a server read. */
export function RefusedDrafts() {
  const drafts = useSyncExternalStore(subscribeRefusedDrafts, getRefusedDrafts, getRefusedDrafts);
  const { t } = useTranslation();
  if (!drafts.size) return null;
  return (
    <aside
      role="alert"
      className="fixed bottom-4 left-4 z-[100] max-h-48 max-w-sm overflow-auto rounded-lg border bg-background p-4 text-sm shadow-lg"
    >
      {t('classroom.saveUpgradeRequired')}
      {[...drafts].map(([id, draft]) => (
        <button
          className="block underline"
          key={id}
          type="button"
          onClick={() => {
            const link = document.createElement('a');
            const url = URL.createObjectURL(draftFile(draft));
            link.href = url;
            link.download = (draft.stage.name.trim() || 'draft') + '-' + id + '.json';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
          }}
        >
          {t('classroom.downloadDraft')} · {draft.stage.name} #{id}
        </button>
      ))}
    </aside>
  );
}
