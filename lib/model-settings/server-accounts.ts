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

/** Whether the server signs in to an account for this registry entry instead of using a key. */
export function isServerAccount(registryId: string | undefined): boolean {
  return (
    registryId !== undefined && getProvider(registryId as ProviderId)?.serverAdapter !== undefined
  );
}

/**
 * Whether the account behind a registry entry is connected, for the entries a
 * view shows. The status is shared and refreshed when the window regains
 * focus; entries that are not server accounts answer false.
 */
export function useServerAccountConnection(
  registryIds: readonly (string | undefined)[],
): (registryId: string | undefined) => boolean {
  const plan = useChatGPTPlanStatus(registryIds.includes(CHATGPT_PLAN_PROVIDER_ID));
  const planConnected = plan.status?.available === true && plan.status.state === 'connected';
  return useCallback(
    (registryId) => registryId === CHATGPT_PLAN_PROVIDER_ID && planConnected,
    [planConnected],
  );
}
