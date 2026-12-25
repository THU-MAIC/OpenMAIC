/**
 * The browser side of `lib/server/model-config/server-adapters.ts`: providers
 * whose account the server signs in to, and whether that account is connected
 * now. Settings and model pickers ask here, so they stay provider neutral;
 * this is the one place that knows which account client serves which entry.
 */
import { useCallback } from 'react';

import { getProvider } from '@/lib/ai/providers';
import { useChatGPTPlanStatus } from '@/lib/chatgpt-plan/client';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import type { ProviderId } from '@/lib/types/provider';

import type { ModelSettingsView } from './client';
import { newProviderId } from './edit';
import { planProvider, type ServiceEntry } from './services';

/** The installation's one ChatGPT account, including a provider declared under another name. */
export function personalAccountPlan(
  view: ModelSettingsView,
  chatEditable: boolean,
): ServiceEntry | undefined {
  const registryId = CHATGPT_PLAN_PROVIDER_ID;
  const provider = planProvider(view, registryId);
  const preset = view.presets.find((entry) => entry.id === registryId);
  // A deployed account is manageable by its personal owner even with keys off or slots locked.
  // Otherwise the server must offer this preset and the workspace must be able to use it.
  if (
    !provider?.accountModelsUrl &&
    (provider?.source === 'deployment' || !view.allowUserKeys || !preset || !chatEditable)
  )
    return undefined;
  return {
    id: provider?.id ?? newProviderId(view, registryId),
    registryId,
    state: provider?.source ?? 'available',
    provider,
    preset,
  };
}

/** Whether the server signs in to an account for this registry entry instead of using a key. */
export function isServerAccount(registryId: string | undefined): boolean {
  return (
    registryId !== undefined && getProvider(registryId as ProviderId)?.serverAdapter !== undefined
  );
}

/**
 * The connection state of the account the owner can manage. An old provider
 * on a deployment that no longer offers the plan needs no status request.
 */
export function useServerAccountConnection(
  registryId: string | undefined,
): (registryId: string | undefined) => boolean {
  const plan = useChatGPTPlanStatus(registryId === CHATGPT_PLAN_PROVIDER_ID);
  const planConnected = plan.status?.available === true && plan.status.state === 'connected';
  return useCallback(
    (registryId) => registryId === CHATGPT_PLAN_PROVIDER_ID && planConnected,
    [planConnected],
  );
}
