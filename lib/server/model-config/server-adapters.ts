/**
 * Providers whose language models the server builds itself, from an account it
 * signed in to rather than from a key. Their registry entries are marked
 * `serverAdapter` (`lib/ai/providers.ts`): `getModel` refuses them, and model
 * resolution, the model list and the settings come here instead.
 */
import type { LanguageModel } from 'ai';

import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { chatGPTPlanAvailability } from '@/lib/server/chatgpt-plan/availability';
import type { ResolvedModel } from '@/lib/server/resolve-model';
import type { ThinkingConfig } from '@/lib/types/provider';
import { accountModelInfo, type AccountModel } from '@/lib/model-settings/account-models';
import { CHATGPT_PLAN_API } from '@/lib/chatgpt-plan/shared';

export interface ServerLanguageModelAdapter {
  /** Why this installation cannot use the provider (caller-facing), or undefined. */
  problem(): string | undefined;
  /**
   * A model the signed-in account offers, with its catalogue entry. The
   * adapter refuses one the account does not list, in its own words.
   */
  model(modelId: string): Promise<{ languageModel: LanguageModel; account: AccountModel }>;
  /** The owner's endpoint for refreshing the catalogue in settings. */
  modelsUrl: string;
  /** The models the signed-in account offers. */
  listModels(): Promise<AccountModel[]>;
}

// An adapter's model code loads when a model is built, not with model resolution.
const chatGPTPlanModels = () => import('@/lib/server/chatgpt-plan/model');

const ADAPTERS: Record<string, ServerLanguageModelAdapter> = {
  'chatgpt-plan': {
    modelsUrl: CHATGPT_PLAN_API.models,
    problem() {
      const availability = chatGPTPlanAvailability();
      if (availability.available) return undefined;
      return availability.reason === 'disabled'
        ? 'The ChatGPT plan provider is turned off (OPENMAIC_CHATGPT_PLAN_ENABLED).'
        : 'The ChatGPT plan provider is available on personal installations only.';
    },
    model: async (modelId) => (await chatGPTPlanModels()).chatGPTPlanAccountModel(modelId),
    listModels: async () => (await chatGPTPlanModels()).listChatGPTPlanModels(),
  },
};

export function serverLanguageModelAdapter(
  registryId: string,
): ServerLanguageModelAdapter | undefined {
  return Object.hasOwn(ADAPTERS, registryId) ? ADAPTERS[registryId] : undefined;
}

/**
 * A server adapter's model as model resolution answers it. Nothing a request
 * or configuration sends (a key, an endpoint, a proxy) applies to it.
 */
export async function serverAdapterModel(
  adapter: ServerLanguageModelAdapter,
  target: {
    registryId: string;
    modelId: string;
    thinkingConfig?: ThinkingConfig;
    contextWindow?: number;
  },
): Promise<ResolvedModel> {
  const problem = adapter.problem();
  if (problem)
    throw new ProviderActionRequiredError(problem, { statusCode: 403, reason: 'unavailable' });
  const { registryId, modelId, thinkingConfig, contextWindow } = target;
  const { languageModel, account } = await adapter.model(modelId);
  return {
    model: languageModel,
    modelInfo: accountModelInfo(account, contextWindow),
    modelString: `${registryId}:${modelId}`,
    providerId: registryId,
    modelId,
    apiKey: '',
    ...(thinkingConfig ? { thinkingConfig } : {}),
    serverManaged: true,
  };
}
