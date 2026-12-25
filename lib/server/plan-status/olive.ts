/**
 * Olive: `GET /api/app/me` reports whether the account's subscription is
 * active and its credits, already as the text to show (`"<1"` for a remainder
 * below one credit). Nothing about capabilities.
 */
import { OLIVE_ORIGIN } from '@/lib/config/olive';
import type { PlanStatus } from '@/lib/model-settings/plan-status';

export const OLIVE_ACCOUNT_URLS: Record<string, string> = {
  olive: `${OLIVE_ORIGIN}/api/app/me`,
};

type Amount = { display?: unknown } | null | undefined;

interface OliveAccount {
  entitlement?: {
    status?: unknown;
    week?: { next_reset_at?: unknown } | null;
    credits?: {
      week?: { limit?: Amount; remaining?: Amount } | null;
      addon?: Amount;
    };
  };
}

const shown = (amount: Amount): string | undefined =>
  typeof amount?.display === 'string' && amount.display ? amount.display : undefined;

export function parseOliveAccount(body: unknown): PlanStatus | undefined {
  const entitlement = (body as OliveAccount | null)?.entitlement;
  if (entitlement?.status === 'expired' || entitlement?.status === 'none') {
    return { quota: { status: 'no-subscription' } };
  }
  const remaining = shown(entitlement?.credits?.week?.remaining);
  const limit = shown(entitlement?.credits?.week?.limit);
  if (entitlement?.status !== 'active' || !remaining || !limit) return undefined;
  const resetsAt = entitlement.week?.next_reset_at;
  const extra = shown(entitlement.credits?.addon);
  return {
    quota: {
      status: 'credits',
      week: {
        remaining,
        limit,
        ...(typeof resetsAt === 'number' && resetsAt > 0
          ? { resetsAt: new Date(resetsAt * 1000).toISOString() }
          : {}),
      },
      ...(extra ? { extra } : {}),
    },
  };
}
