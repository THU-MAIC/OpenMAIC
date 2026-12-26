'use client';

import { useSyncExternalStore } from 'react';
import { modelSettingsClient } from '@/lib/model-settings/client';
import { plansRuntime } from '@/lib/plan-accounts/api';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { CHATGPT_PLAN_PROVIDER_ID, type ChatGPTPlanStatus } from './shared';

/** Which sentence a failure gets: the connection's own by `messageKey` or `reason`, else by `code`. */
export type ChatGPTPlanFailure = { code?: string; reason?: string; messageKey?: string };

type Answer<T> = { ok: true; data: T } | ({ ok: false } & ChatGPTPlanFailure);

/** Ask the Runtime about the ChatGPT plan. A failure is an answer too. */
export async function askChatGPTPlan<T>(
  run: (runtime: typeof plansRuntime, plan: string) => Promise<T>,
): Promise<Answer<T>> {
  try {
    return { ok: true, data: await run(plansRuntime, CHATGPT_PLAN_PROVIDER_ID) };
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) return { ok: false };
    const { code, reason, messageKey } = error;
    return { ok: false, code, reason, messageKey };
  }
}

const empty = { status: null, statusFailed: false };
let snapshot: { status: ChatGPTPlanStatus | null; statusFailed: boolean } = empty;
const listeners = new Set<() => void>();
let loading: Promise<ChatGPTPlanStatus | null> | undefined;

function loadStatus() {
  const request = askChatGPTPlan((runtime, plan) => runtime.getPlanConnection({ plan })).then(
    (answer) => {
      const status = answer.ok ? (answer.data as ChatGPTPlanStatus) : null;
      if (loading === request) {
        const previous = snapshot.status;
        snapshot = { status, statusFailed: !answer.ok };
        loading = undefined;
        listeners.forEach((listener) => listener());
        // A sign-in can finish in another tab. Re-read the choices for this account.
        if (
          previous &&
          status &&
          (previous.state === 'connected' || status.state === 'connected') &&
          (previous.state !== status.state || previous.email !== status.email) &&
          modelSettingsClient.getState().view?.providers.some((provider) => provider.accountPlan)
        )
          void modelSettingsClient.load({ fresh: true });
      }
      return status;
    },
  );
  loading = request;
  return request;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // A newly opened view may follow a background change to the connection.
  if (!loading) void loadStatus();
  if (listeners.size === 1) window.addEventListener('focus', loadStatus);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener('focus', loadStatus);
      loading = undefined;
      snapshot = empty;
    }
  };
}

const getSnapshot = () => snapshot;
const getEmpty = () => empty;
const skip = () => () => {};

/** Settings, model pickers and their billing link share one read and one focus listener. */
export function useChatGPTPlanStatus(offered: boolean) {
  const state = useSyncExternalStore(
    offered ? subscribe : skip,
    offered ? getSnapshot : getEmpty,
    getEmpty,
  );
  return { ...state, loadStatus };
}

export type PlanAccountState = ReturnType<typeof useChatGPTPlanStatus>;
