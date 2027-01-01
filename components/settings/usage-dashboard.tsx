'use client';

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ChartColumn, RefreshCw } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import { formatUsageNumber } from '@/lib/utils/usage-number';
import {
  createRuntimeClient,
  type Usage,
  type UsageBucket,
} from '@/runtime/contract/generated/sdk';

import { SettingsGlyph, SettingsSegments } from './settings-layout';

type UsageKind = UsageBucket['kind'];

const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, cache: 'no-store' }),
});

/** The kinds in their order, each with its name and what it is counted in. */
const KINDS: readonly { kind: UsageKind; nameKey: string; unitKey: string }[] = [
  { kind: 'llm', nameKey: 'settings.capability.chat', unitKey: 'settings.usage.countLlm' },
  { kind: 'video', nameKey: 'settings.capability.video', unitKey: 'settings.usage.countVideo' },
  { kind: 'image', nameKey: 'settings.capability.image', unitKey: 'settings.usage.countImage' },
  { kind: 'tts', nameKey: 'settings.tokenPlan.capTts', unitKey: 'settings.usage.countTts' },
  { kind: 'asr', nameKey: 'settings.tokenPlan.capAsr', unitKey: 'settings.usage.countAsr' },
];

/** The windows to choose from, in days. */
const RANGES = [
  { value: '1', labelKey: 'settings.usage.rangeToday' },
  { value: '7', labelKey: 'settings.usage.range7' },
  { value: '30', labelKey: 'settings.usage.range30' },
] as const;
type Range = (typeof RANGES)[number]['value'];
const LONGEST: Range = '30';

/** The chart's own units; it is stretched to the width it is given. */
const WIDTH = 100;
const HEIGHT = 40;

/**
 * A smooth line through evenly spaced heights that never leaves the range of the two
 * points it runs between: a quiet day stays on the baseline beside a busy one.
 */
export function smoothPath(ys: readonly number[], width: number): string {
  if (!ys.length) return '';
  if (ys.length === 1) return `M0,${ys[0]}H${width}`;
  const step = width / (ys.length - 1);
  const slope = (i: number) => (ys[i + 1] - ys[i]) / step;
  const tangents = ys.map((_, i) => {
    if (i === 0) return slope(0);
    if (i === ys.length - 1) return slope(i - 1);
    const [before, after] = [slope(i - 1), slope(i)];
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  });
  const at = (n: number) => Number(n.toFixed(3));
  return ys.slice(1).reduce(
    (path, y, i) => {
      const [x0, x1] = [i * step, (i + 1) * step];
      const c0 = ys[i] + (tangents[i] * step) / 3;
      const c1 = y - (tangents[i + 1] * step) / 3;
      return `${path}C${at(x0 + step / 3)},${at(c0)} ${at(x1 - step / 3)},${at(c1)} ${at(x1)},${at(y)}`;
    },
    `M0,${at(ys[0])}`,
  );
}

/** Requests over the window: by day, or by hour for today alone. */
function Trend({ points, hourly }: { points: readonly UsageBucket[]; hourly: boolean }) {
  const { t, locale } = useI18n();
  const gradient = useId();
  const [chosen, setChosen] = useState<number | null>(null);
  const last = points.length - 1;
  const marked = chosen === null ? null : Math.min(chosen, last);
  const most = Math.max(1, ...points.map((point) => point.requests));
  const top = (requests: number) => HEIGHT - 1 - (requests / most) * (HEIGHT - 5);
  const line = smoothPath(
    points.map((point) => top(point.requests)),
    WIDTH,
  );
  const share = (index: number) => (last ? index / last : 1);
  const short = (index: number) =>
    hourly
      ? `${points[index].key.slice(11)}:00`
      : new Date(points[index].key).toLocaleDateString(locale, {
          month: 'numeric',
          day: 'numeric',
          timeZone: 'UTC',
        });
  const label = (index: number) =>
    t('settings.usage.dayRequests', {
      date: short(index),
      n: formatUsageNumber(points[index].requests, locale),
    });
  const point = (event: React.PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const across = (event.clientX - box.left) / Math.max(1, box.width);
    setChosen(Math.min(last, Math.max(0, Math.round(across * last))));
  };
  const step = (event: React.KeyboardEvent) => {
    const from = marked ?? last;
    const next = {
      ArrowLeft: marked === null ? last : from - 1,
      ArrowDown: marked === null ? last : from - 1,
      ArrowRight: from + 1,
      ArrowUp: from + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setChosen(Math.min(last, Math.max(0, next)));
  };

  return (
    // Time runs from left to right in every language.
    <div dir="ltr">
      <div
        role="slider"
        tabIndex={0}
        data-testid="usage-trend"
        aria-label={t(hourly ? 'settings.usage.hourlyRequests' : 'settings.usage.dailyRequests')}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={marked ?? last}
        aria-valuetext={label(marked ?? last)}
        onKeyDown={step}
        onBlur={() => setChosen(null)}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => setChosen(null)}
        className="settings-focus relative h-[84px] touch-pan-y rounded-sm outline-none"
      >
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible text-(--usage-llm)"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          <path d={`${line}V${HEIGHT}H0Z`} fill={`url(#${gradient})`} />
          <path
            d={line}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        <span className="absolute inset-x-0 bottom-0 h-px bg-(--settings-line)" />
        {marked !== null && (
          <>
            <span
              className="absolute inset-y-0 w-px bg-(--settings-line-strong)"
              style={{ left: `${share(marked) * 100}%` }}
            />
            <span
              className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-(--settings-card) bg-(--usage-llm)"
              style={{
                left: `${share(marked) * 100}%`,
                top: `${(top(points[marked].requests) / HEIGHT) * 100}%`,
              }}
            />
            {/* It slides along with the day, so it stays inside the card at either end. */}
            <span
              role="presentation"
              className="settings-tip pointer-events-none absolute bottom-full mb-1 whitespace-nowrap"
              style={{
                left: `${share(marked) * 100}%`,
                transform: `translateX(-${share(marked) * 100}%)`,
              }}
            >
              <span className="font-semibold tabular-nums text-(--settings-text)">
                {formatUsageNumber(points[marked].requests, locale)} {t('settings.usage.requests')}
              </span>
              <span className="tabular-nums">{short(marked)}</span>
            </span>
          </>
        )}
      </div>
      <div className="mt-1.5 flex justify-between text-xs tabular-nums text-(--settings-mute)">
        <span>{short(0)}</span>
        {last > 0 && <span>{short(last)}</span>}
      </div>
    </div>
  );
}

export function UsageDashboard() {
  const { t, locale } = useI18n();
  const [data, setData] = useState<Record<Range, Usage> | null>(null);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState<Range>('7');
  const titleId = useId();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
      const read = (days: number) => runtime.getUsage({ days, ...(timeZone ? { timeZone } : {}) });
      const [today, week, month] = await Promise.all([read(1), read(7), read(30)]);
      setData({ '1': today, '7': week, '30': month });
    } catch {
      // best-effort
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const usage = data?.[range];
  const requests = usage?.totals.requests ?? 0;
  const any = !!data?.[LONGEST].totals.requests;
  const rows = useMemo(
    () =>
      KINDS.flatMap((entry) => {
        const bucket = usage?.byKind.find((item) => item.kind === entry.kind);
        if (!bucket?.requests) return [];
        const amount = entry.kind === 'llm' ? bucket.totalTokens : bucket.quantity;
        return [{ ...entry, requests: bucket.requests, amount }];
      }),
    [usage],
  );
  const number = (n: number) => formatUsageNumber(n, locale);
  const percent = (part: number) => {
    const format = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });
    const value = part / Math.max(1, requests);
    return value < 0.01 ? `<${format.format(0.01)}` : format.format(value);
  };

  return (
    <section aria-labelledby={titleId} data-testid="usage-dashboard">
      <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 py-2">
        <SettingsGlyph icon={ChartColumn} hue="green" />
        <h3
          id={titleId}
          title={t('settings.usage.disclaimer')}
          className="min-w-0 flex-1 break-words text-[13.5px] leading-6"
        >
          {t('settings.grouped.recent')}
        </h3>
        {any ? (
          <SettingsSegments
            label={t('settings.usage.range')}
            value={range}
            options={RANGES.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            onChange={setRange}
          />
        ) : (
          data && (
            <p className="shrink-0 text-[13px] text-(--settings-mute)">
              {t('settings.usage.empty')}
            </p>
          )
        )}
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          onClick={() => void load()}
          disabled={loading}
          aria-label={t('settings.usage.refresh')}
          title={t('settings.usage.refresh')}
        >
          <RefreshCw
            className={cn(
              'size-3.5 text-(--settings-mute)',
              loading && 'animate-spin motion-reduce:animate-none',
            )}
            aria-hidden="true"
          />
        </Button>
      </div>
      {any && usage && (
        <div className="pb-3 pt-1">
          <p className="mb-3 flex items-baseline gap-1.5" title={t('settings.usage.disclaimer')}>
            <span
              className="text-[28px] font-semibold leading-8 tracking-tight tabular-nums"
              data-testid="usage-total"
            >
              {number(requests)}
            </span>
            <span className="text-[13px] text-(--settings-mute)">
              {t('settings.usage.requests')}
            </span>
          </p>
          <Trend
            key={range}
            points={range === '1' ? usage.byHour : usage.byDay}
            hourly={range === '1'}
          />
          {rows.length > 0 && (
            <>
              <div className="mt-4 flex h-2 gap-0.5" aria-hidden="true">
                {rows.map((row) => (
                  <span
                    key={row.kind}
                    className="h-full min-w-1.5 basis-0 rounded-full"
                    style={{ flexGrow: row.requests, backgroundColor: `var(--usage-${row.kind})` }}
                  />
                ))}
              </div>
              <ul className="mt-1.5 divide-y text-[13px]">
                {rows.map((row) => (
                  <li key={row.kind} className="flex min-h-9 items-center gap-2.5 py-1.5">
                    <span
                      className="size-2.5 shrink-0 rounded-[3px]"
                      style={{ backgroundColor: `var(--usage-${row.kind})` }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 break-words">{t(row.nameKey)}</span>
                    {/* The kinds have no unit in common, so the shares are of the requests. */}
                    <span
                      className="shrink-0 text-xs tabular-nums text-(--settings-mute)"
                      title={t('settings.usage.modelRequests', { n: number(row.requests) })}
                    >
                      {percent(row.requests)}
                      <span className="sr-only">
                        {' '}
                        {t('settings.usage.modelRequests', { n: number(row.requests) })}
                      </span>
                    </span>
                    <span className="min-w-28 shrink-0 text-end">
                      <span className="font-semibold tabular-nums">{number(row.amount)}</span>{' '}
                      <span className="text-xs text-(--settings-mute)">{t(row.unitKey)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}
