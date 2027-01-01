'use client';

import { useCallback } from 'react';
import { toast } from 'sonner';

import { useWorkbenchShellExtensions } from '@/lib/workbench/shell-extensions';

/** What the host offers for a failure of this code (`errorAction`), if anything. */
export function ErrorAction({ code, onRetry }: { code?: string; onRetry?: () => void }) {
  const { errorAction } = useWorkbenchShellExtensions();
  return code ? errorAction?.(code, onRetry) : null;
}

/** An error toast with what the host offers for the failure's code. */
export function useErrorToast() {
  const { errorAction } = useWorkbenchShellExtensions();
  return useCallback(
    (sentence: string, code: string | undefined) => {
      const action = code ? errorAction?.(code) : undefined;
      if (action) toast.error(sentence, { action });
      else toast.error(sentence);
    },
    [errorAction],
  );
}
