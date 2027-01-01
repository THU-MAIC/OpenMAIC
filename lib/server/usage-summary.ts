/** The deployment-wide usage log by model, by day, by hour and by kind. Pure usage: no cost. */
import { readUsageRecords, type UsageRecord, type UsageUnit } from '@/lib/server/usage-storage';
import type { Usage, UsageBucket as Bucket } from '@/runtime/contract/schema/usage';

const DAY = 86_400_000;
const QUARTER = 900_000;

function emptyBucket(key: string, kind: Bucket['kind'], unit: UsageUnit): Bucket {
  return {
    key,
    kind,
    unit,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    quantity: 0,
  };
}

function unitOf(r: UsageRecord): UsageUnit {
  return r.unit ?? 'token';
}

function addTo(bucket: Bucket, r: UsageRecord): void {
  bucket.requests += 1;
  bucket.inputTokens += r.inputTokens;
  bucket.outputTokens += r.outputTokens;
  bucket.cacheReadTokens += r.cacheReadTokens;
  bucket.cacheCreationTokens += r.cacheCreationTokens;
  // `inputTokens` is the provider-reported prompt token total; for
  // OpenAI-compatible providers it already includes cached input tokens. Keep
  // cache read/write counts as separate breakdown fields, but don't add them
  // again to the displayed aggregate.
  bucket.totalTokens += r.inputTokens + r.outputTokens;
  bucket.quantity += r.quantity ?? 0;
}

/** The hour of a moment in a time zone, as `YYYY-MM-DDTHH`. Throws for a zone that does not exist. */
function hourKeys(timeZone: string): (at: number) => string {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
  });
  // Every zone is a whole number of quarters off UTC, so one answer serves a quarter.
  const known = new Map<number, string>();
  return (at) => {
    const quarter = Math.floor(at / QUARTER);
    let key = known.get(quarter);
    if (key === undefined) {
      const part = Object.fromEntries(
        format.formatToParts(quarter * QUARTER).map(({ type, value }) => [type, value]),
      );
      key = `${part.year}-${part.month}-${part.day}T${part.hour}`;
      known.set(quarter, key);
    }
    return key;
  };
}

/** Whether a name is a time zone this server knows. */
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export interface UsageSummaryOptions {
  /** `YYYY-MM`; all of them when left out. */
  months?: string[];
  /** Only the last days up to today; every one of them is then listed, also without any use. */
  days?: number;
  /** Where a day begins and ends; UTC when left out. */
  timeZone?: string;
  /** Injected clock for deterministic tests. */
  now?: number;
}

export async function readUsageSummary({
  months,
  days,
  timeZone = 'UTC',
  now = Date.now(),
}: UsageSummaryOptions = {}): Promise<Usage> {
  const hourOf = hourKeys(timeZone);
  const today = hourOf(now).slice(0, 10);
  const byModel = new Map<string, Bucket>();
  const byDay = new Map<string, Bucket>();
  const byHour = new Map<string, Bucket>();
  const byKind = new Map<Bucket['kind'], Bucket>();
  let totalRequests = 0;
  let totalLlmTokens = 0;

  let wantedMonths = months;
  if (days !== undefined) {
    for (let back = days - 1; back >= 0; back -= 1) {
      const key = new Date(Date.parse(today) - back * DAY).toISOString().slice(0, 10);
      byDay.set(key, emptyBucket(key, 'llm', 'token'));
    }
    if (!months) {
      // The log is kept by UTC month; a day elsewhere can begin or end in the next one.
      const inWindow = new Set<string>();
      for (let back = days + 1; back >= 0; back -= 1) {
        inWindow.add(new Date(now - back * DAY).toISOString().slice(0, 7));
      }
      wantedMonths = [...inWindow];
    }
  }
  const lastHour = Number(hourOf(now).slice(11));
  for (let hour = 0; hour <= lastHour; hour += 1) {
    const key = `${today}T${String(hour).padStart(2, '0')}`;
    byHour.set(key, emptyBucket(key, 'llm', 'token'));
  }

  for (const r of await readUsageRecords({ months: wantedMonths })) {
    const hour = hourOf(r.createdAt);
    const dk = hour.slice(0, 10);
    if (days !== undefined && !byDay.has(dk)) continue;

    totalRequests += 1;
    if (r.kind === 'llm') {
      totalLlmTokens += r.inputTokens + r.outputTokens;
    }

    const mk = r.modelString || r.modelId;
    if (!byModel.has(mk)) byModel.set(mk, emptyBucket(mk, r.kind, unitOf(r)));
    addTo(byModel.get(mk)!, r);

    if (!byDay.has(dk)) byDay.set(dk, emptyBucket(dk, 'llm', 'token'));
    addTo(byDay.get(dk)!, r);
    const inHour = byHour.get(hour);
    if (inHour) addTo(inHour, r);

    if (!byKind.has(r.kind)) byKind.set(r.kind, emptyBucket(r.kind, r.kind, unitOf(r)));
    addTo(byKind.get(r.kind)!, r);
  }

  return {
    totals: { requests: totalRequests, llmTokens: totalLlmTokens },
    byModel: [...byModel.values()].sort((a, b) => b.requests - a.requests),
    byDay: [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key)),
    byHour: [...byHour.values()],
    byKind: [...byKind.values()],
  };
}
