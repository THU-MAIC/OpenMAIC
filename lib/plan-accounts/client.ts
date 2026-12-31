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
/** A start without an answer has failed; the server itself gives the provider 20 seconds. */
const START_SECONDS = 30;

/** A lost connection and a refusal are the same here: no answer. */
const answered = <T>(request: Promise<T>): Promise<T | undefined> => request.catch(() => undefined);

/** A sign-in the user has yet to finish on the provider's page. */
export type PendingPlanSignIn = PlanSignIn & { plan: string; startedAt: number };

export type PlanSignInEnd = Exclude<PlanSignInOutcome['outcome'], 'pending'>;

/** A sign-in that ended without a connection, kept until the next one starts. */
export interface PlanSignInFailure {
  plan: string;
  outcome: Exclude<PlanSignInEnd, 'connected' | 'cancelled'>;
  code?: string;
}

/**
 * The sign-in a settings page waits for, one at a time. It is always in one of
 * four states: starting (`busy` without `pending`), `pending`, `failure`, or none
 * of them. `onEnd` is told how it ended.
 */
export function usePlanSignIn(
  onEnd: (plan: string, outcome: PlanSignInEnd, code?: string) => void,
) {
  const { locale } = useI18n();
  const [pending, setPending] = useState<PendingPlanSignIn | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<PlanSignInFailure | null>(null);
  /** The latest start; an answer to an earlier one, or to one given up, is not for this page. */
  const run = useRef(0);
  const latestOnEnd = useRef(onEnd);
  useEffect(() => {
    latestOnEnd.current = onEnd;
  });
  useEffect(
    () => () => {
      run.current += 1;
    },
    [],
  );

  const end = useCallback((plan: string, outcome: PlanSignInEnd, code?: string) => {
    setPending(null);
    setFailure(outcome === 'connected' || outcome === 'cancelled' ? null : { plan, outcome, code });
    latestOnEnd.current(plan, outcome, code);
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

  /** `withCode`: a code to enter on the provider's page, also where the browser could come back. */
  const start = async (
    plan: string,
    mode: PlanApplyMode,
    { withCode = false }: { withCode?: boolean } = {},
  ) => {
    const current = ++run.current;
    setPending(null);
    setFailure(null);
    setBusy(true);
    // Opened within the click, so the browser lets it through; filled in below.
    const tab = !withCode && isLoopbackPage() ? window.open('', '_blank') : null;
    const request = plansRuntime.startPlanSignIn({
      plan,
      // Without an origin to come back to, the server answers with a code.
      body: { ...(withCode ? {} : { origin: window.location.origin }), locale, slots: mode },
    });
    let started: PlanSignIn;
    try {
      started = await withinSeconds(START_SECONDS, request);
    } catch (error) {
      tab?.close();
      abandon(plan, request);
      if (run.current !== current) return;
      setBusy(false);
      end(plan, 'failed', error instanceof RuntimeApiError ? error.code : undefined);
      return;
    }
    if (run.current !== current) {
      tab?.close();
      abandon(plan, request);
      return;
    }
    setBusy(false);
    if (tab) {
      tab.opener = null;
      tab.location.href = started.url;
    }
    setPending({ ...started, plan, startedAt: Date.now() });
  };

  const cancel = async () => {
    setFailure(null);
    if (!pending) {
      // Still starting: nobody waits for the answer any more.
      if (busy) {
        run.current += 1;
        setBusy(false);
      }
      return;
    }
    const current = run.current;
    setBusy(true);
    const { plan, attemptId } = pending;
    const answer = await answered(plansRuntime.cancelPlanSignIn({ plan, attemptId }));
    if (run.current !== current) return;
    setBusy(false);
    // Already approved: it is being saved, and the poll reports how that ends.
    if (answer?.outcome === 'pending') return;
    end(plan, answer?.outcome ?? 'cancelled');
  };

  return { pending, busy, failure, start, cancel };
}

/** Ends an attempt whose answer came too late for the page that asked for it. */
function abandon(plan: string, request: Promise<PlanSignIn>): void {
  request.then(
    ({ attemptId }) => answered(plansRuntime.cancelPlanSignIn({ plan, attemptId })),
    () => undefined,
  );
}

function withinSeconds<T>(seconds: number, request: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer in time')), seconds * 1000);
    request.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** The server chooses the flow from the page's origin; only a page on its own machine is redirected. */
function isLoopbackPage(): boolean {
  return (
    window.location.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  );
}
