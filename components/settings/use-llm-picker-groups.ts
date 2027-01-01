'use client';

// Builds the groups of language models for the course model settings and for the
// picker in the home toolbar: the language services this workspace can use, plans
// first, and in a plan its recommended order. Services and models come from the
// server's view of the model settings; the browser stores no provider.

import { isServerAccount, useServerAccountConnection } from '@/lib/model-settings/server-accounts';
import type { ProviderView } from '@/lib/model-settings/client';
import { useMemo } from 'react';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import type { ModelSettingsView } from '@/lib/model-settings/client';
import { providerLabel, providersFor } from '@/lib/model-settings/edit';
import { accountPlanEntry } from '@/lib/model-settings/shape';
import type { ModelPickerGroup } from './model-picker';
import { logoInverts, providerLogo } from './service-display';

/** Each plan's preset id → its rank (the Token Plan list order) and recommended model order. */
const PLAN_ORDER: ReadonlyMap<string, { rank: number; models: readonly string[] }> = new Map(
  TOKEN_PLAN_PRESETS.map((plan, rank) => [
    tokenPlanPresetId(plan.id),
    { rank, models: plan.modalities.llm?.defaultModels ?? [] },
  ]),
);

/**
 * The language model groups of a model settings view: one per provider that
 * serves chat (the server's and the workspace's), plans first in the Token
 * Plan order, each plan's models in its recommended order.
 */
export function llmPickerGroups(
  view: ModelSettingsView | null,
  providers = view ? providersFor(view, 'chat') : [],
): ModelPickerGroup[] {
  if (!view) return [];
  return providers
    .map((provider, index) => {
      const plan = PLAN_ORDER.get(provider.preset);
      const accountPlan = isServerAccount(registryOf(provider));
      const rank = plan ? new Map(plan.models.map((id, i) => [id, i] as const)) : null;
      return {
        index,
        group: {
          id: provider.id,
          name: providerLabel(view, provider.id),
          isTokenPlan: !!plan || accountPlan,
          // As Models and services shows it; a custom endpoint gets the generic icon.
          icon: providerLogo(view, provider.id, 'chat') ?? null,
          invertIcon: logoInverts(view, provider.id, 'chat'),
          planRank: plan?.rank ?? (accountPlan ? PLAN_ORDER.size : Number.MAX_SAFE_INTEGER),
          models: (provider.capabilities.chat?.models ?? [])
            .map((model) => ({
              id: model.id,
              name: model.name,
              thinking: model.capabilities?.thinking,
            }))
            .sort(
              (a, b) =>
                (rank?.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
                (rank?.get(b.id) ?? Number.MAX_SAFE_INTEGER),
            ),
        } satisfies ModelPickerGroup & { planRank: number },
      };
    })
    .sort((a, b) => a.group.planRank - b.group.planRank || a.index - b.index)
    .map(({ group: { planRank: _planRank, ...group } }) => group);
}

const registryOf = (provider: ProviderView) =>
  provider.capabilities.chat?.registryId ?? provider.preset;

/** Keep saved assignments, but offer a server account's models only while it is connected. */
export function useChatPickerProviders(view: ModelSettingsView | null) {
  const providers = useMemo(() => (view ? providersFor(view, 'chat') : []), [view]);
  const account = view && accountPlanEntry(view)?.provider;
  const isConnected = useServerAccountConnection(account ? registryOf(account) : undefined);
  return useMemo(
    () =>
      providers.filter(
        (provider) => !isServerAccount(registryOf(provider)) || isConnected(registryOf(provider)),
      ),
    [isConnected, providers],
  );
}

export function useLLMPickerGroups(view: ModelSettingsView | null): ModelPickerGroup[] {
  const providers = useChatPickerProviders(view);
  return useMemo(() => llmPickerGroups(view, providers), [view, providers]);
}
