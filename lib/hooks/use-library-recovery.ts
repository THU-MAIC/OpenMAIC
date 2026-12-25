'use client';

import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { useI18n } from '@/lib/hooks/use-i18n';

/** How long a library that could not be read waits before it is read again. */
export const LIBRARY_RETRY_MS = 10_000;

/**
 * What both home pages do while the last read of the library failed: read it
 * again every {@link LIBRARY_RETRY_MS} until that works, while the page is
 * visible. Courses already on screen stay there, and one message per outage
 * says they may be out of date. A page that never had them shows
 * `LibraryUnavailable` in their place instead.
 */
export function useLibraryRecovery({
  failed,
  shown,
  read,
}: {
  /** Whether the last read of the courses or of the folders failed. */
  readonly failed: boolean;
  /** Whether the courses have been read before, so there is a list to keep. */
  readonly shown: boolean;
  readonly read: () => Promise<unknown>;
}): void {
  const { t } = useI18n();
  const latest = useRef({ read, t });
  useEffect(() => {
    latest.current = { read, t };
  });

  useEffect(() => {
    if (failed && shown) toast.error(latest.current.t('classroom.libraryRefreshFailed'));
  }, [failed, shown]);

  useEffect(() => {
    if (!failed) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const schedule = () => {
      timer = setTimeout(async () => {
        if (!document.hidden) await latest.current.read();
        if (!stopped) schedule();
      }, LIBRARY_RETRY_MS);
    };
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [failed]);
}
