'use client';

/** The browser side of `/api/plan-accounts/*`: start a sign-in, ask how it stands, give it up. */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PlanApplyMode } from '@/lib/model-settings/token-plan';

import type { PlanAccountOutcome, PlanAccountStart } from './shared';

const BROWSER_POLL_SECONDS = 2;

async function post<T>(path: 'connect' | 'attempt', body: object): Promise<T | undefined> {
  try {
    const response = await fetch(`/api/plan-accounts/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.ok ? ((await response.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** A sign-in the user has yet to finish on the provider's page. */
export type PendingPlanSignIn = PlanAccountStart & { plan: string; startedAt: number };

export type PlanSignInEnd = Exclude<PlanAccountOutcome, 'pending'>;

/** The sign-in a settings page waits for, one at a time. `onEnd` is told how it ended. */
export function usePlanSignIn(onEnd: (plan: string, outcome: PlanSignInEnd) => void) {
  const [pending, setPending] = useState<PendingPlanSignIn | null>(null);
  const [busy, setBusy] = useState(false);
  const latestOnEnd = useRef(onEnd);
  useEffect(() => {
    latestOnEnd.current = onEnd;
  });

  const end = useCallback((plan: string, outcome: PlanSignInEnd) => {
    setPending(null);
    latestOnEnd.current(plan, outcome);
  }, []);

  useEffect(() => {
    if (!pending) return;
    const { plan, attemptId, expiresAt } = pending;
    const every = (pending.flow === 'code' ? pending.interval : BROWSER_POLL_SECONDS) * 1000;
    let active = true;
    let timer = setTimeout(check, every);
    async function check() {
      const answer = await post<{ outcome: PlanAccountOutcome }>('attempt', { attemptId });
      if (!active) return;
      if (answer && answer.outcome !== 'pending') return end(plan, answer.outcome);
      // Without an answer the attempt may still finish, until it is too old to.
      if (!answer && Date.now() >= expiresAt) return end(plan, 'expired');
      timer = setTimeout(check, every);
    }
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pending, end]);

  const start = async (plan: string, mode: PlanApplyMode) => {
    setBusy(true);
    // Opened within the click, so the browser lets it through; filled in below.
    const tab = isLoopbackPage() ? window.open('', '_blank') : null;
    const started = await post<PlanAccountStart>('connect', { plan, mode });
    setBusy(false);
    if (!started) {
      tab?.close();
      latestOnEnd.current(plan, 'failed');
      return;
    }
    if (tab) {
      tab.opener = null;
      tab.location.href = started.url;
    }
    setPending({ ...started, plan, startedAt: Date.now() });
  };

  const cancel = async () => {
    if (!pending) return;
    setBusy(true);
    const answer = await post<{ outcome: PlanAccountOutcome }>('attempt', {
      attemptId: pending.attemptId,
      cancel: true,
    });
    setBusy(false);
    // Already approved: it is being saved, and the poll reports how that ends.
    if (answer?.outcome === 'pending') return;
    end(pending.plan, answer?.outcome ?? 'cancelled');
  };

  return { pending, busy, start, cancel };
}

/** The server chooses the flow from the page's origin; only a page on its own machine is redirected. */
function isLoopbackPage(): boolean {
  return (
    window.location.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  );
}
