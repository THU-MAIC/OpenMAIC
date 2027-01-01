'use client';

// Olive, the one connection that serves all six capabilities, connected by
// signing in to its account: a browser tab that comes back by itself, or a code
// typed on the Olive page when the server runs on another machine. The server
// then saves the workspace's provider and fills the capabilities that have
// nothing chosen; what the workspace picked itself stays.

import { CircleAlert, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { OLIVE_ORIGIN } from '@/lib/config/olive';
import { useI18n } from '@/lib/hooks/use-i18n';
import { errorText } from '@/lib/i18n/error-text';
import {
  modelSettingsClient,
  type ApplyChange,
  type ModelSettingsView,
  type PresetView,
  type ProviderView,
} from '@/lib/model-settings/client';
import { planProvider } from '@/lib/model-settings/services';
import { tokenPlanListed } from '@/lib/model-settings/shape';
import { usePlanSignIn, type PlanSignInFailure } from '@/lib/plan-accounts/client';
import { cn } from '@/lib/utils';

import { planFigure, planWarningText } from './plan-card';
import { PlanAccountSignIn } from './plan-account-sign-in';
import { usePlanQuotas, type QuotaEntry } from './plan-quota';
import { reportApply } from './server-settings';
import { ConfirmButton, SettingsNote } from './settings-layout';

export const OLIVE_NAME = 'Olive';
export const OLIVE_ID = 'olive';
const OLIVE_SUBSCRIPTION_URL = `${OLIVE_ORIGIN}/subscription`;
const PA = 'settings.planAccount';
const TP = 'settings.tokenPlan';
const OV = 'settings.olive';

export interface OlivePlan {
  /** Whether the workspace may connect or manage Olive at all. */
  listed: boolean;
  preset: PresetView | undefined;
  provider: ProviderView | undefined;
  /** Signed in and usable; false once the sign-in has lapsed. */
  connected: boolean;
  expired: boolean;
  /** The workspace's own connection (the deployment's is read-only here). */
  own: boolean;
  quota: QuotaEntry | undefined;
  signIn: ReturnType<typeof usePlanSignIn>;
  /** `withCode`: by a code to enter on the Olive page, instead of a page that comes back. */
  connect: (options?: { withCode?: boolean }) => void;
  /** Gives up a sign-in that is still waiting. */
  cancel: () => void;
  refresh: () => void;
  disconnect: () => Promise<void>;
}

/**
 * `shown`: whether the sign-in panel is on the page, which then says itself why a
 * sign-in failed. `onSettled` runs when one ended connected or given up.
 */
export function useOlivePlan(
  view: ModelSettingsView,
  apply: ApplyChange,
  shown: boolean,
  onSettled: () => void,
): OlivePlan {
  const { t } = useI18n();
  const preset = view.presets.find((entry) => entry.id === OLIVE_ID);
  const provider = planProvider(view, OLIVE_ID);
  const own = provider?.source === 'workspace';
  const listed = !!provider || (!!preset && tokenPlanListed(view, preset));
  const quotas = usePlanQuotas(own && provider?.key?.set ? [provider.id] : []);
  const quota = provider ? quotas.entries[provider.id] : undefined;
  const expired =
    !!provider && own && (!!provider.key?.unreadable || quota?.quota?.status === 'expired');
  const connected =
    !!provider && !expired && (provider.source === 'deployment' || !!provider.key?.set);

  const signIn = usePlanSignIn((planId, outcome, code) => {
    if (planId !== OLIVE_ID) return;
    if (outcome === 'cancelled') {
      onSettled();
      toast.info(t(`${PA}.cancelled`));
      return;
    }
    if (outcome !== 'connected') {
      if (!shown) toast.error(failureText({ outcome, code }, t));
      return;
    }
    onSettled();
    toast.success(t(`${PA}.connected`, { name: OLIVE_NAME }));
    void modelSettingsClient.load({ fresh: true });
    if (provider) quotas.refresh(provider.id, true);
  });

  return {
    listed,
    preset,
    provider,
    connected,
    expired,
    own,
    quota,
    signIn,
    connect: ({ withCode = false } = {}) => {
      // One sign-in at a time: pressing the card again shows the one under way.
      if (!preset || signIn.busy || (signIn.pending && !withCode)) return;
      void signIn.start(OLIVE_ID, 'keep', { withCode });
    },
    cancel: () => void signIn.cancel(),
    refresh: () => {
      if (provider) quotas.refresh(provider.id);
    },
    disconnect: async () => {
      if (!provider || !own) return;
      if (reportApply(await apply({ kind: 'remove-provider', id: provider.id }, view), t)) {
        toast.success(t(`${TP}.saved`));
      }
    },
  };
}

type T = (key: string, options?: Record<string, unknown>) => string;

/** Why a sign-in did not connect, in the reader's language. */
function failureText({ outcome, code }: Pick<PlanSignInFailure, 'outcome' | 'code'>, t: T) {
  if (outcome === 'denied') return t(`${PA}.cancelled`);
  if (outcome === 'expired') return t('settings.chatgptPlan.errorExpired');
  return errorText(t, code, `${PA}.retry`);
}

/** Under the cards while signing in: what the Olive page waits for, and the code to type there. */
export function OliveSignInPanel({ olive }: { olive: OlivePlan }) {
  const { t } = useI18n();
  const { signIn } = olive;
  if (signIn.pending) {
    return (
      <PlanAccountSignIn
        name={OLIVE_NAME}
        pending={signIn.pending}
        busy={signIn.busy}
        onCancel={olive.cancel}
        onUseCode={() => olive.connect({ withCode: true })}
      />
    );
  }
  if (signIn.busy) {
    return (
      <p role="status" className="flex items-center gap-3 text-[13.5px] font-medium leading-6">
        <span className="settings-glyph">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        </span>
        {t(`${OV}.opening`)}
      </p>
    );
  }
  // Never a spinner with nothing behind it: either it failed, or it has yet to start.
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3" data-testid="olive-sign-in-idle">
      {signIn.failure && (
        <p
          role="alert"
          className="flex min-w-0 flex-1 basis-52 items-center gap-3 text-[13.5px] font-medium leading-5"
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-(--settings-danger-soft) text-(--settings-danger)">
            <CircleAlert className="size-4" aria-hidden="true" />
          </span>
          {failureText(signIn.failure, t)}
        </p>
      )}
      <div className="ms-auto flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => olive.connect({ withCode: true })}
        >
          {t(`${PA}.useCode`)}
        </Button>
        <Button type="button" size="sm" onClick={() => olive.connect()}>
          {t(signIn.failure ? 'settings.skills.retry' : `${OV}.connect`)}
        </Button>
      </div>
    </div>
  );
}

/** The card's menu: remaining credits, the Olive page, refresh and disconnect. */
export function OliveMenu({ olive, onClose }: { olive: OlivePlan; onClose: () => void }) {
  const { t, locale } = useI18n();
  const answer = olive.quota?.quota;
  const figure = planFigure(answer, t, locale);
  const warning = planWarningText(figure.warning, t);
  const credits = answer?.status === 'credits' ? answer : undefined;
  const resetsAt = credits?.week.resetsAt ? new Date(credits.week.resetsAt) : undefined;
  const resetText =
    resetsAt && !Number.isNaN(resetsAt.getTime())
      ? t(`${TP}.quotaResetsAt`, {
          time: resetsAt.toLocaleString(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }),
        })
      : undefined;
  const item =
    'settings-focus flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-start text-[13px] font-medium outline-none transition-colors hover:bg-(--settings-hover)';
  return (
    <div className="w-[272px]" data-testid="olive-menu">
      <div className="px-4 pb-3 pt-3.5">
        {(figure.caption || resetText) && (
          <div className="mb-1 flex items-baseline justify-between gap-2 text-xs text-(--settings-mute)">
            {figure.caption ? <span>{figure.caption}</span> : <span />}
            {resetText && <span className="shrink-0 tabular-nums">{resetText}</span>}
          </div>
        )}
        <div className="flex items-baseline gap-1.5">
          {olive.quota?.loading && !answer ? (
            <Loader2
              className="size-5 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <span
              className={cn(
                'min-w-0 break-words font-semibold tabular-nums',
                figure.figure ? 'text-2xl leading-8 tracking-[-0.02em]' : 'text-sm leading-6',
              )}
            >
              {figure.value}
            </span>
          )}
          {credits && figure.percent !== undefined && (
            <span className="text-xs text-(--settings-mute)">
              {t(`${TP}.creditsOf`, { limit: credits.week.limit })}
            </span>
          )}
          {warning && (
            <span className="ms-auto rounded-md bg-(--settings-warn) px-1.5 text-[11px] font-semibold leading-5 text-(--settings-warn-ink)">
              {warning}
            </span>
          )}
        </div>
        {figure.percent !== undefined && <OliveMeter percent={figure.percent} className="mt-2" />}
      </div>
      <div className="border-t p-1.5">
        <a
          href={OLIVE_SUBSCRIPTION_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="olive-subscription-link"
          className={item}
        >
          <span className="min-w-0 flex-1">{t(`${OV}.manageSubscription`)}</span>
          <ExternalLink className="size-3.5 text-(--settings-mute)" aria-hidden="true" />
        </a>
        {olive.own && (
          <>
            <button
              type="button"
              className={item}
              disabled={!!olive.quota?.loading}
              onClick={olive.refresh}
              data-testid="olive-refresh-quota"
            >
              <span className="min-w-0 flex-1">{t('settings.usage.refresh')}</span>
              <RefreshCw
                className={cn(
                  'size-3.5 text-(--settings-mute)',
                  olive.quota?.loading && 'animate-spin motion-reduce:animate-none',
                )}
                aria-hidden="true"
              />
            </button>
            <ConfirmButton
              className="h-9 w-full justify-start"
              label={t(`${TP}.disconnect`)}
              confirmLabel={t('settings.quickAccess.confirmDisconnect')}
              onConfirm={() => {
                onClose();
                void olive.disconnect();
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}

function OliveMeter({ percent, className }: { percent: number; className?: string }) {
  const width = Math.min(100, Math.max(0, percent));
  return (
    <span
      aria-hidden="true"
      className={cn('block h-1 overflow-hidden rounded-full bg-(--settings-tint)', className)}
    >
      <span
        className="block h-full rounded-full bg-(--settings-ok)"
        style={{ width: `${width}%` }}
      />
    </span>
  );
}

/** The sign-in lapsed: say so, and offer it again. */
export function OliveExpired({
  olive,
  onDisconnected,
}: {
  olive: OlivePlan;
  onDisconnected: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="space-y-3">
      <SettingsNote warn>{t(`${PA}.expiredHint`, { name: OLIVE_NAME })}</SettingsNote>
      <div className="flex justify-end gap-2">
        <ConfirmButton
          label={t(`${TP}.disconnect`)}
          confirmLabel={t('settings.quickAccess.confirmDisconnect')}
          onConfirm={() => void olive.disconnect().then(onDisconnected)}
        />
        <Button type="button" size="sm" onClick={() => olive.connect()}>
          {t(`${PA}.reconnect`)}
        </Button>
      </div>
    </div>
  );
}
