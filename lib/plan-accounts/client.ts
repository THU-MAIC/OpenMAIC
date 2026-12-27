'use client';

/** The browser side of a plan's sign-in: start it, ask how it stands, give it up. */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useI18n } from '@/lib/hooks/use-i18n';
import type { PlanApplyMode } from '@/lib/model-settings/token-plan';
import {
  RuntimeApiError,
  type PlanSignIn,
  type PlanSignInOutcome,
} from '@/runtime/contract/generated/sdk';

import { plansRuntime } from './api';

const BROWSER_POLL_SECONDS = 2;

/** A lost connection and a refusal are the same here: no answer. */
const answered = <T>(request: Promise<T>): Promise<T | undefined> => request.catch(() => undefined);

/** A sign-in the user has yet to finish on the provider's page. */
export type PendingPlanSignIn = PlanSignIn & { plan: string; startedAt: number };

export type PlanSignInEnd = Exclude<PlanSignInOutcome['outcome'], 'pending'>;

/** The sign-in a settings page waits for, one at a time. `onEnd` is told how it ended. */
export function usePlanSignIn(
  onEnd: (plan: string, outcome: PlanSignInEnd, code?: string) => void,
) {
  const { locale } = useI18n();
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
    const every = (pending.interval ?? BROWSER_POLL_SECONDS) * 1000;
    let active = true;
    let timer = setTimeout(check, every);
    async function check() {
      const answer = await answered(plansRuntime.checkPlanSignIn({ plan, attemptId }));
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
    let started: PlanSignIn;
    try {
      started = await plansRuntime.startPlanSignIn({
        plan,
        body: { origin: window.location.origin, locale, slots: mode },
      });
    } catch (error) {
      tab?.close();
      latestOnEnd.current(
        plan,
        'failed',
        error instanceof RuntimeApiError ? error.code : undefined,
      );
      return;
    } finally {
      setBusy(false);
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
    const { plan, attemptId } = pending;
    const answer = await answered(plansRuntime.cancelPlanSignIn({ plan, attemptId }));
    setBusy(false);
    // Already approved: it is being saved, and the poll reports how that ends.
    if (answer?.outcome === 'pending') return;
    end(plan, answer?.outcome ?? 'cancelled');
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
