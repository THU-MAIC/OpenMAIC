import { createRuntimeClient } from '@/runtime/contract/generated/sdk';
import type { ModelInfo, ThinkingCapability } from '@/lib/types/provider';
import type { ModelSettingsView } from './client';

/** A model returned by a signed-in account's discovery endpoint. */
export interface AccountModel {
  id: string;
  name: string;
  contextWindow?: number;
  vision?: boolean;
  thinking?: ThinkingCapability;
}

export function accountModelInfo(model: AccountModel, contextWindow?: number): ModelInfo {
  return {
    id: model.id,
    name: model.name,
    contextWindow: contextWindow ?? model.contextWindow,
    capabilities: { vision: model.vision, thinking: model.thinking },
  };
}

/** Add catalogue details to the saved choices; settings stay usable when discovery fails. */
export async function loadAccountModelDetails(
  view: ModelSettingsView,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<ModelSettingsView | undefined> {
  const lists = new Map<string, Promise<AccountModel[] | undefined>>();
  const runtime = createRuntimeClient({
    baseUrl: '/api',
    fetch: (url, init) => fetchImpl(String(url), { ...init, cache: 'no-store' }),
  });
  const read = (plan: string) =>
    runtime.listPlanModels({ plan }).then(
      ({ models }) => models as AccountModel[],
      () => undefined,
    );
  const providers = await Promise.all(
    view.providers.map(async (provider) => {
      const chat = provider.capabilities.chat;
      const plan = provider.accountPlan;
      if (!plan || !chat?.models.length) return provider;
      if (!lists.has(plan)) lists.set(plan, read(plan));
      const catalogue = await lists.get(plan)!;
      if (!catalogue) return provider;
      const models = chat.models.flatMap((row) => {
        const listed = catalogue.find(({ id }) => id === row.id);
        return listed ? [accountModelInfo(listed, row.contextWindow)] : [];
      });
      return { ...provider, capabilities: { ...provider.capabilities, chat: { ...chat, models } } };
    }),
  );
  if (providers.some((provider, i) => provider !== view.providers[i]))
    return { ...view, providers };
}
