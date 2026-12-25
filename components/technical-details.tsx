'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { useI18n } from '@/lib/hooks/use-i18n';

/**
 * The code and original text of a failure, closed until it is asked for, below
 * the sentence that explains it: the disclosure of the workbench's notices
 * (`components/workbench/chat/system-node.tsx`) on the app's own colors.
 */
export function TechnicalDetails({ code, message }: { code?: string; message?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const detail = [code, message].filter(Boolean).join('\n');
  if (!detail) return null;
  return (
    <div className="flex w-full flex-col items-center gap-1">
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
