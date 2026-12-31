'use client';

// A sign-in to a plan's account that the user finishes on the provider's own
// page: that page brings the browser back by itself, or the user enters a code
// there. The settings page waits meanwhile.

import type { ReactNode } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { PendingPlanSignIn } from '@/lib/plan-accounts/client';

import { CopyButton, copyText } from './copy-button';

const PA = 'settings.planAccount';

/** One of the numbered steps. */
function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col justify-between gap-2">
      <p className="flex items-start gap-2 text-[13px] font-medium leading-5">
        <span
          aria-hidden="true"
          className="grid size-5 shrink-0 place-items-center rounded-full bg-(--settings-accent-soft) text-[11px] font-semibold tabular-nums text-(--settings-accent-ink)"
        >
          {n}
        </span>
        {title}
      </p>
      {children}
    </li>
  );
}

export function PlanAccountSignIn({
  name,
  pending,
  busy,
  onCancel,
  onUseCode,
}: {
  name: string;
  pending: PendingPlanSignIn;
  busy: boolean;
  onCancel: () => void;
  /** Starts again with a code, when the page that comes back does not work out. */
  onUseCode: () => void;
}) {
  const { t } = useI18n();
  const cancel = (
    <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={busy}>
      {t('common.cancel')}
    </Button>
  );
  const waiting = (text: string) => (
    <p
      role="status"
      className="me-auto flex min-w-0 items-center gap-2 text-xs leading-5 text-(--settings-mute)"
    >
      <Loader2
        className="size-3.5 shrink-0 animate-spin text-(--settings-accent) motion-reduce:animate-none"
        aria-hidden="true"
      />
      {text}
    </p>
  );
  if (pending.flow === 'browser') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {waiting(t('settings.chatgptPlan.waiting'))}
        {cancel}
        <Button type="button" size="sm" variant="outline" onClick={onUseCode} disabled={busy}>
          {t(`${PA}.useCode`)}
        </Button>
        <Button size="sm" asChild>
          <a href={pending.url} target="_blank" rel="noopener noreferrer">
            {t('settings.chatgptPlan.openSignIn')}
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
      </div>
    );
  }
  const minutes = Math.max(1, Math.round((pending.expiresAt - pending.startedAt) / 60_000));
  const code = pending.userCode ?? '';
  return (
    <>
      <ol className="grid gap-x-5 gap-y-4 @lg:grid-cols-2">
        <Step n={1} title={t(`${PA}.copyCode`)}>
          <div className="flex h-10 items-center gap-2 rounded-lg border bg-(--settings-canvas) pe-1 ps-3">
            <code
              data-testid="device-code"
              className="min-w-0 flex-1 select-all break-all font-mono text-lg font-semibold leading-7 tracking-[0.12em]"
            >
              {code}
            </code>
            <CopyButton iconOnly text={code} label={t(`${PA}.copyCode`)} />
          </div>
        </Step>
        <Step n={2} title={t(`${PA}.enterCode`, { name })}>
          <Button className="h-10! w-full" asChild>
            <a
              href={pending.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => void copyText(code, event.currentTarget)}
            >
              {t(`${PA}.copyAndOpen`, { name })}
              <ExternalLink aria-hidden="true" />
            </a>
          </Button>
        </Step>
      </ol>
      <div className="settings-panel-foot flex flex-wrap items-center gap-2">
        {waiting(t(`${PA}.waitingForCode`, { minutes }))}
        {cancel}
      </div>
    </>
  );
}
