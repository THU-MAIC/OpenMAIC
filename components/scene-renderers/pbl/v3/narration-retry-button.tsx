'use client';

import { RotateCcw } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';

/** Retries speech on the current lesson playhead, independently of the tutor's response. */
export function NarrationRetryButton({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-testid="pbl-narration-retry"
      className="pointer-events-auto inline-flex min-h-7 max-w-36 items-center gap-1 rounded px-1.5 text-start text-xs font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-1"
      title={t('pblV3.assistant.narrationFailed')}
      onClick={onRetry}
    >
      <RotateCcw size={14} className="shrink-0" aria-hidden="true" />
      {t('pblV3.assistant.retryNarration')}
    </button>
  );
}
