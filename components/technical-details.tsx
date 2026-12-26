'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { ErrorAction } from '@/components/error-action';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';

/**
 * Below the sentence that explains a failure: the host's action for its code, then
 * the code and original text, closed until they are asked for: the disclosure of the workbench's notices
 * (`components/workbench/chat/system-node.tsx`) on the app's own colors.
 */
export function TechnicalDetails({
  code,
  message,
  onRetry,
  align = 'center',
}: {
  code?: string;
  message?: string;
  /** What the page's own retry does, for the host's action. */
  onRetry?: () => void;
  /** Where the sentence above is aligned. */
  align?: 'center' | 'start';
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const detail = [code, message].filter(Boolean).join('\n');
  if (!detail) return null;
  return (
    <div
      className={cn(
        'flex w-full flex-col gap-1',
        align === 'start' ? 'items-start' : 'items-center',
      )}
    >
      <ErrorAction code={code} onRetry={onRetry} />
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex w-fit cursor-pointer items-center gap-0.5 rounded-sm text-[11px] leading-[17px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        <span aria-hidden="true">
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </span>
        <span>{t('workbench.system.technicalDetails')}</span>
      </button>
      {open ? (
        <pre
          data-testid="technical-details"
          className="m-0 max-h-40 w-full overflow-auto whitespace-pre-wrap break-words rounded-sm border bg-background p-2 text-left font-mono text-[11px] leading-[16.5px] text-muted-foreground"
        >
          {detail}
        </pre>
      ) : null}
    </div>
  );
}
