'use client';

// A connected subscription on a tinted card: whose it is, what is left of it in
// large figures, and a warning when it needs a look. Its colour is the
// vendor's where one is known here, and ink otherwise.

import type { CSSProperties, ReactNode } from 'react';

import { useI18n } from '@/lib/hooks/use-i18n';
import type { PlanQuota, PlanQuotaWindow } from '@/lib/model-settings/plan-status';
import { cn } from '@/lib/utils';

import { ServiceLogo } from './service-logo';

const tp = 'settings.tokenPlan';

/**
 * The accent of a plan, by the vendor part of its id. White text on
 * each has a contrast of at least 4.5 (checked by a test), so some are a shade
 * darker than the vendor's own.
 */
export const PLAN_COLORS: Record<string, string> = {
  minimax: '#d92b49',
  kimi: '#1c62e8',
  'volcengine-ark': '#0b57d0',
  xiaomi: '#b84a00',
  deepseek: '#3d57e0',
  'chatgpt-plan': '#0b7a5e',
};

export function planColor(planId: string): string {
  return PLAN_COLORS[planId.replace(/-intl$/, '')] ?? 'var(--settings-ink-card)';
}

export function planStyle(planId: string): CSSProperties {
  return { '--plan-color': planColor(planId) } as CSSProperties;
}

/** Capabilities a plan may meter on their own. */
const CATEGORY_LABEL_KEYS: Record<string, string> = {
  video: `${tp}.capVideo`,
};

type T = (key: string, options?: Record<string, unknown>) => string;

/** Shares below this are worth a warning before they run out. */
const LOW_PERCENT = 10;

/**
 * A share left as shown, in percent: rounded, except that a share above 0
 * never reads 0 (it reads "<1"). Only a share of 0 or less is exhausted.
 */
export function shownPercent(remaining: number): string {
  const rounded = Math.round(remaining);
  return rounded <= 0 && remaining > 0 ? '<1' : String(rounded);
}

/** What a window covers: "every 5 hours", for one capability where it is metered alone. */
export function windowTitle(window: PlanQuotaWindow, t: T): string {
  const period =
    window.period === 'hours'
      ? t(`${tp}.leftHours`, { n: window.hours ?? '?' })
      : t(window.period === 'week' ? `${tp}.leftWeek` : `${tp}.leftMonth`);
  if (!window.category) return period;
  const key = CATEGORY_LABEL_KEYS[window.category];
  return `${key ? t(key) : window.category} · ${period}`;
}

/** What a card says about a plan: a figure, or a word where there is none. */
export interface PlanFigure {
  /** The large text. */
  value: string;
  /** Whether `value` is a figure (set larger) rather than a word. */
  figure?: boolean;
  /** What the figure is of. */
  caption?: string;
  /** The share left, for the meter. */
  percent?: number;
  warning?: 'low' | 'used-up' | 'signed-out';
}

const amount = (text: string) => Number(text.replace(/[,\s<]/g, ''));

/** Parse a credit display string for summing (`"<1"` contributes 0 whole credits). */
function exactCreditAmount(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('<')) return 0;
  const parsed = Number(trimmed.replace(/[,\s]/g, ''));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasPositiveCredits(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('<')) return true;
  const parsed = Number(trimmed.replace(/[,\s]/g, ''));
  return Number.isFinite(parsed) && parsed > 0;
}

function formatCreditSum(sum: number): string {
  return String(Math.round(sum * 1e6) / 1e6);
}

/** Whether a share left calls for a look. */
export const warningFor = (percent: number | undefined): PlanFigure['warning'] =>
  percent === undefined || Number.isNaN(percent)
    ? undefined
    : percent <= 0
      ? 'used-up'
      : percent <= LOW_PERCENT
        ? 'low'
        : undefined;

/** The window with the least left, which is the one that stops the plan. */
function lowestWindow(windows: readonly PlanQuotaWindow[]) {
  let lowest: PlanQuotaWindow | undefined;
  for (const window of windows) {
    if (window.remainingPercent === undefined) continue;
    if (!lowest || window.remainingPercent < lowest.remainingPercent!) lowest = window;
  }
  return lowest;
}

/** Currencies whose unit is written the way people say it; the rest by the browser's name. */
const CURRENCIES = ['CNY', 'USD'];

/** What a balance is of: "balance in yuan". */
export function balanceCaption(currency: string, t: T, locale: string): string {
  let name = currency;
  if (CURRENCIES.includes(currency)) name = t(`${tp}.currency.${currency}`);
  else {
    try {
      name = new Intl.DisplayNames(locale, { type: 'currency' }).of(currency) ?? currency;
    } catch {
      // Not a currency code: as the vendor wrote it.
    }
  }
  return t(`${tp}.balanceOf`, { currency: name });
}

/** What to show for a plan's quota; "connected" when the vendor does not say. */
export function planFigure(quota: PlanQuota | undefined, t: T, locale: string): PlanFigure {
  const connected = { value: t(`${tp}.statusConnected`) };
  if (!quota || quota.status === 'unavailable') return connected;
  if (quota.status === 'expired')
    return { value: t('settings.planAccount.reconnect'), warning: 'signed-out' };
  if (quota.status === 'no-subscription') return { value: t(`${tp}.notSubscribed`) };
  if (quota.status === 'credits') {
    const { remaining, limit } = quota.week;
    const caption = t(`${tp}.remainingCredits`);
    const weekHas = hasPositiveCredits(remaining);
    const extraHas = hasPositiveCredits(quota.extra);
    if (extraHas) {
      let value = quota.extra!;
      if (weekHas) {
        const weekNum = exactCreditAmount(remaining);
        const extraNum = exactCreditAmount(quota.extra);
        if (weekNum !== undefined && extraNum !== undefined) {
          value = weekNum === 0 && extraNum === 0 ? remaining : formatCreditSum(weekNum + extraNum);
        }
      }
      return { value, figure: true, caption };
    }
    const remNum = remaining === '0' ? 0 : amount(remaining);
    const limitNum = amount(limit);
    const percent =
      Number.isFinite(remNum) && Number.isFinite(limitNum) && limitNum > 0 && remNum <= limitNum
        ? (remNum / limitNum) * 100
        : undefined;
    return {
      value: remaining,
      figure: true,
      caption,
      ...(percent !== undefined ? { percent } : {}),
      warning: percent !== undefined ? warningFor(percent) : remNum <= 0 ? 'used-up' : undefined,
    };
  }
  const lowest = lowestWindow(quota.windows);
  if (lowest) {
    const percent = lowest.remainingPercent!;
    return {
      value: `${shownPercent(percent)}%`,
      figure: true,
      caption: windowTitle(lowest, t),
      percent,
      warning: warningFor(percent),
    };
  }
  if (quota.windows.some((window) => window.unlimited)) {
    return { value: t(`${tp}.quotaUnlimited`) };
  }
  // The first balance with money in it: a vendor may list an empty currency first.
  const balance = quota.balances.find((entry) => Number(entry.amount) > 0) ?? quota.balances[0];
  if (!balance) return connected;
  return {
    value: balance.amount,
    figure: true,
    caption: balanceCaption(balance.currency, t, locale),
    warning: Number(balance.amount) <= 0 ? 'used-up' : undefined,
  };
}

const WARNING_KEYS: Record<NonNullable<PlanFigure['warning']>, string> = {
  low: `${tp}.warnLow`,
  'used-up': `${tp}.warnUsedUp`,
  'signed-out': `${tp}.warnSignedOut`,
};

export const planWarningText = (warning: PlanFigure['warning'], t: T) =>
  warning && t(WARNING_KEYS[warning]);

/** A warning on a subscription card. */
export function CardBadge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-full bg-(--settings-warn) px-2.5 py-0.5 text-sm font-medium leading-5 text-(--settings-warn-ink)">
      {children}
    </span>
  );
}

/** How much is left, on a coloured card. */
export function CardMeter({ percent, label }: { percent: number; label?: string }) {
  const value = Math.min(100, Math.max(0, percent));
  return (
    <span
      className="block h-[7px] overflow-hidden rounded bg-foreground/10"
      {...(label
        ? {
            role: 'meter',
            'aria-label': label,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': Math.round(value),
          }
        : { 'aria-hidden': true })}
    >
      <span className="block h-full rounded bg-(--plan-meter)" style={{ width: `${value}%` }} />
    </span>
  );
}

/** A figure's size: long amounts step down so that they stay on one line. */
export function figureSize(value: string): string {
  if (value.length > 11) return 'text-xl tracking-[-0.5px]';
  if (value.length > 7) return 'text-2xl tracking-[-1px]';
  return 'text-3xl tracking-[-2px]';
}

export function PlanCard({
  id,
  planId,
  name,
  icon,
  figure,
  hint,
  onClick,
}: {
  id: string;
  planId: string;
  name: string;
  icon?: string;
  figure: PlanFigure;
  /** More about it for whoever asks: a tooltip, and read out after the name. */
  hint?: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const warning = planWarningText(figure.warning, t);
  return (
    <button
      type="button"
      id={id}
      onClick={onClick}
      title={hint}
      aria-label={[name, warning, [figure.caption, figure.value].filter(Boolean).join(' '), hint]
        .filter(Boolean)
        .join(', ')}
      className="settings-plan settings-tile flex h-full w-full flex-col p-5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none"
      style={planStyle(planId)}
    >
      <span className="flex w-full items-center gap-3">
        <ServiceLogo src={icon} size={40} />
        <span className="min-w-0 flex-1 break-words text-base font-medium leading-6">{name}</span>
      </span>
      <span className="mt-auto block w-full pt-4">
        {warning && (
          <span className="mb-1 flex">
            <CardBadge>{warning}</CardBadge>
          </span>
        )}
        <span
          className={cn(
            'block font-semibold leading-[1.15] tabular-nums',
            figure.figure ? cn('truncate', figureSize(figure.value)) : 'break-words text-2xl',
          )}
        >
          {figure.value}
        </span>
        {figure.caption && (
          <span className="block break-words text-sm font-medium leading-6">{figure.caption}</span>
        )}
      </span>
      {figure.percent !== undefined && (
        <span className="mt-3.5 block w-full">
          <CardMeter percent={figure.percent} />
        </span>
      )}
    </button>
  );
}

/** The cards beside each other: one alone is a banner, two and four pair up, the rest go in threes. */
export function PlanCards({ count, children }: { count: number; children: ReactNode }) {
  const threes = count === 3 || count > 4;
  return (
    <ul
      className={cn(
        'grid grid-cols-1 gap-3.5',
        count > 1 && '@md:grid-cols-2',
        threes && '@2xl:grid-cols-3',
        count > 3
          ? 'auto-rows-[minmax(176px,auto)]'
          : count === 1
            ? 'auto-rows-[minmax(200px,auto)]'
            : 'auto-rows-[minmax(176px,auto)] @md:auto-rows-[minmax(236px,auto)]',
      )}
    >
      {children}
    </ul>
  );
}
