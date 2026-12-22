'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';

/**
 * Stands where the course list would be when it could not be read, so that a
 * library out of reach does not look like an empty one. It stays until a read
 * works: this button's, or one the page makes by itself (`useLibraryRecovery`).
 */
export function LibraryUnavailable({
  onRetry,
  className,
  titleClassName,
  buttonClassName,
}: {
  readonly onRetry: () => Promise<unknown>;
  readonly className?: string;
  readonly titleClassName?: string;
  readonly buttonClassName?: string;
}) {
  const { t } = useI18n();
  const [retrying, setRetrying] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const retry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      if (mounted.current) setRetrying(false);
    }
  };

  return (
    <div role="status" data-testid="library-unavailable" className={className}>
      <p className={titleClassName}>{t('classroom.libraryUnavailable')}</p>
      <p className="mt-1 text-balance">{t('classroom.libraryUnavailableHint')}</p>
      <button
        type="button"
        data-testid="library-unavailable-retry"
        onClick={() => void retry()}
        disabled={retrying}
        className={cn('mt-3.5', buttonClassName)}
      >
        <RefreshCw className={cn('size-3.5', retrying && 'animate-spin')} aria-hidden="true" />
        {t('common.retry')}
      </button>
    </div>
  );
}
