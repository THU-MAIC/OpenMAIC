'use client';

import { useI18n } from '@/lib/hooks/use-i18n';

export function ReplySuggestions({
  labels,
  onPick,
}: {
  labels: readonly string[];
  onPick: (label: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="pbl-reply-suggestions grid w-96 max-w-full auto-rows-fr grid-cols-2 gap-1.5 has-[:only-child]:w-fit has-[:only-child]:grid-cols-1"
      data-testid="pbl-reply-suggestions"
      role="group"
      aria-label={t('roundtable.yourTurn')}
    >
      {labels.map((label) => (
        <button
          key={label}
          type="button"
          className="min-h-9 cursor-pointer rounded-full border border-primary/25 bg-background px-3.5 py-1.5 text-center text-sm leading-snug text-balance text-primary [overflow-wrap:anywhere] transition-colors hover:border-primary/60 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-accent pointer-coarse:min-h-11"
          onClick={() => onPick(label)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
