'use client';

// A sign-in to a plan's account that the user finishes on the provider's own
// page: that page brings the browser back by itself, or the user enters a code
// there. The settings page waits meanwhile.

import { ExternalLink, Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { PendingPlanSignIn } from '@/lib/plan-accounts/client';

const PA = 'settings.planAccount';

export function PlanAccountSignIn({
  name,
  pending,
  busy,
  onCancel,
}: {
  name: string;
  pending: PendingPlanSignIn;
  busy: boolean;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const cancel = (
    <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
      {t('common.cancel')}
    </Button>
  );
  if (pending.flow === 'browser') {
    return (
      <div className="space-y-3">
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
          {t('settings.chatgptPlan.waiting')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <a href={pending.url} target="_blank" rel="noopener noreferrer">
              {t('settings.chatgptPlan.openSignIn')}
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
          {cancel}
        </div>
      </div>
    );
  }
  const minutes = Math.max(1, Math.round((pending.expiresAt - pending.startedAt) / 60_000));
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t(`${PA}.enterCode`, { name })}</p>
      <p className="select-all rounded-lg border bg-background py-3 text-center font-mono text-2xl font-semibold tracking-widest">
        {pending.userCode}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" asChild>
          <a
            href={pending.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => {
              // A page served over plain HTTP has no clipboard: the code is then typed.
              void navigator.clipboard?.writeText(pending.userCode ?? '').catch(() => undefined);
            }}
          >
            {t(`${PA}.copyAndOpen`, { name })}
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </Button>
        {cancel}
      </div>
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
        {t(`${PA}.waitingForCode`, { minutes })}
      </p>
    </div>
  );
}
