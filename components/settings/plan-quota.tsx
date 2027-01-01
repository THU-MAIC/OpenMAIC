'use client';

// The quota a connected plan's vendor reports for its saved key, asked once per
// workspace provider while the page is open and shared by the cards and the
// selected plan's panel. A vendor without a query, or one that does not
// answer, reads "unavailable": the page cannot tell which. Credits are shown as
// the vendor wrote them, never converted or added up.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import type { PlanQuota, PlanQuotaWindow } from '@/lib/model-settings/plan-status';
import { readProviderQuota } from '@/lib/model-settings/provider-checks';
import {
  CardBadge,
  CardMeter,
  figureSize,
  planStyle,
  balanceCaption,
  planFigure,
  planWarningText,
  warningFor,
  shownPercent,
  windowTitle,
} from './plan-card';

const tp = 'settings.tokenPlan';

export interface QuotaEntry {
  quota?: PlanQuota;
  loading: boolean;
  /** When the answer shown was received. */
  at?: number;
}

/**
 * The quota of each provider id, asked when an id first appears and again
 * for one id on refresh. Replacing a key discards that connection's old answer.
 */
export function usePlanQuotas(providerIds: readonly string[]) {
  const [entries, setEntries] = useState<Record<string, QuotaEntry>>({});
  const visible = useRef(new Set<string>());
  const latest = useRef(new Map<string, number>());
  const key = providerIds.join('\n');

  /** Ask once; state changes only when the answer arrives. */
  const ask = useCallback(async (id: string) => {
    const request = (latest.current.get(id) ?? 0) + 1;
    latest.current.set(id, request);
    const quota = await readProviderQuota(id);
    if (latest.current.get(id) !== request) return;
    setEntries((current) => ({
      ...current,
      [id]: { quota, loading: false, at: Date.now() },
    }));
  }, []);

  useEffect(() => {
    const ids = new Set(key ? key.split('\n') : []);
    const removed = [...visible.current].filter((id) => !ids.has(id));
    if (removed.length) {
      for (const id of removed) latest.current.set(id, (latest.current.get(id) ?? 0) + 1);
      setEntries((current) => {
        const next = { ...current };
        for (const id of removed) delete next[id];
        return next;
      });
    }
    for (const id of ids) {
      if (!visible.current.has(id)) void ask(id);
    }
    visible.current = ids;
  }, [key, ask]);

  const refresh = (id: string, keyChanged = false) => {
    setEntries((current) => ({
      ...current,
      [id]: keyChanged ? { loading: true } : { ...current[id], loading: true },
    }));
    void ask(id);
  };
  return { entries, refresh };
}

/** Actions on the quota panel. */
const QUOTA_ACTION =
  'inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-(--settings-line-strong) bg-(--settings-control) px-3.5 py-1.5 text-sm font-medium text-foreground outline-none transition-colors hover:bg-(--settings-control-hover) focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';

/** One figure of the panel, with its meter and when it starts over. */
function Figure({
  value,
  word,
  caption,
  percent,
  warning,
  children,
}: {
  value: string;
  /** `value` is a word, not a figure. */
  word?: boolean;
  caption?: string;
  percent?: number;
  /** What is wrong with it, beside the figure. */
  warning?: string;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          className={cn(
            'min-w-0 break-words font-semibold leading-[1.15] tabular-nums',
            word ? 'text-2xl' : figureSize(value),
          )}
        >
          {value}
        </span>
        {warning && <CardBadge>{warning}</CardBadge>}
      </p>
      {caption && <p className="text-sm font-medium leading-6">{caption}</p>}
      {percent !== undefined && (
        <div className="py-1.5">
          <CardMeter percent={percent} label={caption} />
        </div>
      )}
      {children && <div className="space-y-1 text-sm font-medium leading-6">{children}</div>}
    </div>
  );
}

/**
 * The selected plan's quota on the plan's colour: a figure and a meter per
 * window with its reset time, or the balance per currency; where it cannot be
 * looked up, that it is connected and the vendor's own page.
 */
export function PlanQuotaCard({
  planId,
  name,
  entry,
  onRefresh,
  accountUrl,
}: {
  planId: string;
  name: string;
  entry: QuotaEntry | undefined;
  onRefresh: () => void;
  /** The vendor page to check the balance or top up (none: no link). */
  accountUrl?: string;
}) {
  const { t, locale } = useI18n();
  const quota = entry?.quota;
  if (quota?.status === 'expired') return null;

  const resets = (iso: string | undefined) => {
    const at = iso ? new Date(iso) : null;
    return at && !Number.isNaN(at.getTime())
      ? t(`${tp}.quotaResetsAt`, {
          time: at.toLocaleString(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }),
        })
      : undefined;
  };

  const windowFigure = (window: PlanQuotaWindow, index: number) => {
    const percent = window.remainingPercent;
    const calls =
      window.used !== undefined && window.total !== undefined
        ? t(`${tp}.quotaCalls`, { used: window.used, total: window.total })
        : undefined;
    const reset = resets(window.resetsAt);
    return (
      <Figure
        key={index}
        value={
          window.unlimited
            ? t(`${tp}.quotaUnlimited`)
            : percent !== undefined
              ? `${shownPercent(percent)}%`
              : t(`${tp}.quotaUnknown`)
        }
        word={window.unlimited || percent === undefined}
        caption={windowTitle(window, t)}
        percent={window.unlimited ? undefined : percent}
        warning={window.unlimited ? undefined : planWarningText(warningFor(percent), t)}
      >
        {reset && <p>{reset}</p>}
        {calls && <p>{calls}</p>}
      </Figure>
    );
  };

  const summary = planFigure(quota, t, locale);
  const warning = planWarningText(summary.warning, t);
  const figures = !quota ? (
    <p role="status" className="flex min-h-14 items-center">
      <Loader2 className="size-6 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      <span className="sr-only">{t('common.loading')}</span>
    </p>
  ) : quota.status === 'credits' ? (
    <Figure
      value={summary.value}
      caption={summary.caption}
      percent={summary.percent}
      warning={warning}
    >
      {summary.percent !== undefined && <p>{t(`${tp}.creditsOf`, { limit: quota.week.limit })}</p>}
      {quota.week.resetsAt && <p>{resets(quota.week.resetsAt)}</p>}
    </Figure>
  ) : quota.status === 'available' && (quota.windows.length || quota.balances.length) ? (
    <>
      {quota.windows.map(windowFigure)}
      {quota.balances.map((balance) => (
        <Figure
          key={balance.currency}
          value={balance.amount}
          caption={balanceCaption(balance.currency, t, locale)}
          warning={Number(balance.amount) <= 0 ? warning : undefined}
        />
      ))}
    </>
  ) : (
    <Figure value={summary.value} word warning={warning} />
  );
  // Where the vendor is the one to ask: no figures here, or a balance to top up.
  const check =
    accountUrl &&
    quota &&
    (quota.status === 'unavailable' ||
      quota.status === 'no-subscription' ||
      (quota.status === 'available' && (quota.balances.length > 0 || !quota.windows.length)));

  return (
    <section
      aria-label={t(`${tp}.quotaTitle`)}
      className="settings-plan relative p-6"
      style={planStyle(planId)}
    >
      <button
        type="button"
        onClick={onRefresh}
        disabled={!!entry?.loading}
        aria-label={t('settings.usage.refresh')}
        title={
          entry?.at
            ? t(`${tp}.quotaUpdatedAt`, {
                time: new Date(entry.at).toLocaleTimeString(locale, { timeStyle: 'short' }),
              })
            : undefined
        }
        className="absolute end-4 top-4 grid size-9 place-items-center rounded-full bg-(--settings-control) outline-none transition-colors hover:bg-(--settings-control-hover) focus-visible:ring-2 focus-visible:ring-ring"
      >
        <RefreshCw
          className={cn('size-[18px]', entry?.loading && 'animate-spin motion-reduce:animate-none')}
          aria-hidden="true"
        />
      </button>
      <div className="grid grid-cols-1 gap-x-8 gap-y-6 pe-11 @md:grid-cols-2 @2xl:grid-cols-[repeat(auto-fit,minmax(170px,1fr))]">
        {figures}
      </div>
      {check && (
        <a
          href={accountUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={
            quota.status === 'unavailable' ? t(`${tp}.quotaUnavailableTitle`, { name }) : undefined
          }
          className={cn(QUOTA_ACTION, 'mt-4')}
        >
          {t(`${tp}.checkBalance`)}
          <ExternalLink className="size-4" aria-hidden="true" />
        </a>
      )}
    </section>
  );
}
