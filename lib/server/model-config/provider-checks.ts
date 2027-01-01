/**
 * What the settings ask a configured provider: whether it works, which models
 * it has and what is left of its plan. The provider is named by its id and
 * reached with its stored key and endpoint, resolved exactly as for a real
 * use of it (`./saved-provider.ts`); a client sends neither.
 *
 * `workspaceId` is the owner whose own providers count beside the
 * deployment's, or null for none. A provider that cannot be used throws a
 * {@link ProviderCheckError}. Its text is fixed, or the adapter's own without
 * the provider's key: a response body, a parser's output or a transport error
 * is logged and never answered.
 */
import { getProvider, type ProviderId } from '@/lib/ai/providers';
import { callLLM } from '@/lib/ai/llm';
import { getProviderPreset } from '@/lib/config/provider-presets';
import { createLogger } from '@/lib/logger';
import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import type { ImageProviderId, VideoProviderId } from '@/lib/media/types';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import type { PlanQuota } from '@/lib/model-settings/plan-status';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { readWorkspaceModelConfig } from '@/lib/persistence/workspace-model-config';
import { providerActionRequired, upstreamHttpStatus } from '@/lib/server/llm-error-response';
import { withMediaProviderFetch } from '@/lib/server/media-provider-fetch';
import { testImageConnectivity } from '@/lib/server/media/image-registry';
import { testVideoConnectivity } from '@/lib/server/media/video-registry';
import { fetchModels, ModelFetchError, ModelListTooLargeError } from '@/lib/server/model-fetch';
import { fetchPlanStatus, hasPlanStatus } from '@/lib/server/plan-status';
import type { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { validateClientBaseUrl } from '@/lib/server/ssrf-guard';
import { hostErrorCode, type ErrorCode } from '@/runtime/contract/schema/error-codes';

import { checkDocument } from './document-check';
import { ModelConfigurationError } from './llm';
import { WorkspaceEndpointError, type MediaConnection } from './media';
import { ModelAuthorizationError } from './model-authorization';
import { missing, ProviderCheckError, withoutKeys } from './provider-check-error';
import { SlotResolutionError } from './resolve-slot';
import { SlotDisabledError } from './runtime';
import {
  savedChatEndpoint,
  savedLanguageModel,
  savedMediaConnection,
  savedProviderRef,
} from './saved-provider';
import { serverLanguageModelAdapter, type ServerLanguageModelAdapter } from './server-adapters';

const log = createLogger('ProviderChecks');

export interface ProviderCheckRequest {
  capability: 'chat' | 'image' | 'video' | 'document';
  model?: string;
}

const WHAT = {
  chat: 'language model',
  image: 'image',
  video: 'video',
  document: 'document',
} as const;

const CONNECTED = { message: 'Connection successful' };
const KEY_REFUSED = 'API key is invalid or expired';

function actionRequired(
  failure: ProviderActionRequiredError,
  code: ErrorCode = 'PROVIDER_ACTION_REQUIRED',
): ProviderCheckError {
  const { statusCode, message, reason, messageKey } = failure;
  // 401 is about the caller's own credential, never about the provider's.
  return new ProviderCheckError(code, statusCode === 401 ? 403 : statusCode, message, {
    reason,
    messageKey,
  });
}

/** Why the provider cannot be asked at all, or the error itself when it is none of these. */
function unusable(error: unknown, what: string): unknown {
  if (error instanceof ModelAuthorizationError) {
    return new ProviderCheckError('PROVIDER_DISABLED', 403, error.message);
  }
  // Another owner's provider is no different from one that does not exist.
  if (error instanceof SlotResolutionError) {
    const message = `No such ${what} provider is configured`;
    return new ProviderCheckError(hostErrorCode('MISSING_PROVIDER'), 400, message);
  }
  if (error instanceof SlotDisabledError) {
    const message = `${what} is turned off on this server`;
    return new ProviderCheckError('PROVIDER_DISABLED', 403, message);
  }
  if (error instanceof WorkspaceEndpointError) {
    return new ProviderCheckError('INVALID_URL', 403, error.message);
  }
  if (error instanceof ModelConfigurationError) {
    return new ProviderCheckError(error.code, 400, error.message);
  }
  const failure = providerActionRequired(error);
  return failure ? actionRequired(failure) : error;
}

async function usable<T>(what: string, resolve: Promise<T>): Promise<T> {
  try {
    return await resolve;
  } catch (error) {
    throw unusable(error, what);
  }
}

/** Try the provider for one of its capabilities. It may cost a little. */
export async function checkSavedProvider(
  workspaceId: string | null,
  providerId: string,
  { capability, model }: ProviderCheckRequest,
): Promise<{ message: string; reply?: string }> {
  if (capability === 'chat') return checkChat(workspaceId, providerId, model);
  // A document service has no models.
  const ref = savedProviderRef(providerId, capability === 'document' ? undefined : model)!;
  const connection = await usable(
    WHAT[capability],
    savedMediaConnection(workspaceId, capability, ref),
  );
  return capability === 'document' ? checkDocument(connection) : checkMedia(capability, connection);
}

async function checkChat(workspaceId: string | null, providerId: string, model?: string) {
  if (!model?.trim()) throw missing('Model name is required');
  const ref = savedProviderRef(providerId, model)!;
  const resolved = await usable(WHAT.chat, savedLanguageModel(workspaceId, ref));
  try {
    const { text } = await callLLM(
      {
        model: resolved.model,
        prompt: 'Say "OK" if you can hear me.',
        maxOutputTokens: 64,
      },
      'verify-model',
      undefined,
      // Probe the exact model that was named: a fallback would report a dead
      // or mis-keyed model as healthy. The shared layer disables the fallback
      // for the 'verify-model' source automatically.
      { mode: 'disabled', enabled: false },
    );
    return { ...CONNECTED, reply: text };
  } catch (error) {
    const failure = providerActionRequired(error);
    if (failure) throw actionRequired(failure);
    log.error(`Model check failed [model="${ref}"]:`, withoutKeys(String(error), resolved));
    throw chatFailure(upstreamHttpStatus(error));
  }
}

/** By the provider's HTTP status only: its text can hold anything. */
function chatFailure(status: number | undefined): ProviderCheckError {
  if (status === 401 || status === 403) {
    return new ProviderCheckError('PROVIDER_AUTH_FAILED', 403, KEY_REFUSED);
  }
  if (status === 404) {
    const message = 'Model not found or API endpoint error';
    return new ProviderCheckError('PROVIDER_NOT_FOUND', 404, message);
  }
  if (status === 429) {
    const message = 'API rate limit exceeded, please try again later';
    return new ProviderCheckError('RATE_LIMITED', 429, message);
  }
  if (status !== undefined) {
    const message = `API request failed (HTTP ${Math.floor(status / 100)}xx)`;
    return new ProviderCheckError('UPSTREAM_ERROR', 502, message);
  }
  // Refused, unresolvable, timed-out, redirecting and policy-blocked targets,
  // and unreadable responses, all get the same answer.
  return new ProviderCheckError(
    'PROVIDER_UNREACHABLE',
    502,
    'Cannot connect to API server, please check the Base URL',
  );
}

async function checkMedia(capability: 'image' | 'video', connection: MediaConnection) {
  const { apiKey = '', baseUrl, managed, userEndpoint } = connection;
  let result: { success: boolean; message: string };
  try {
    if (capability === 'image') {
      const providerId = connection.providerId as ImageProviderId;
      const model =
        connection.modelId ??
        (connection.trustsModelCatalogue === false
          ? undefined
          : IMAGE_PROVIDERS[providerId]?.models?.[0]?.id);
      const config = { providerId, apiKey, baseUrl, model };
      result = await testImageConnectivity(withMediaProviderFetch(config, managed, userEndpoint));
    } else {
      const providerId = connection.providerId as VideoProviderId;
      const model = connection.modelId ?? VIDEO_PROVIDERS[providerId]?.models?.[0]?.id;
      const config = { providerId, apiKey, baseUrl, model };
      result = await testVideoConnectivity(withMediaProviderFetch(config, managed));
    }
  } catch (error) {
    log.error(`The ${capability} provider check failed:`, withoutKeys(String(error), connection));
    throw new ProviderCheckError('UPSTREAM_ERROR', 502, 'Connectivity test error');
  }
  const message = withoutKeys(result.message, connection);
  if (!result.success) throw new ProviderCheckError('UPSTREAM_ERROR', 502, message);
  return { message };
}

/** Model ids that are not chat models. */
const NON_CHAT_PATTERN = /(tts|asr|whisper|embedding|rerank|mineru|image|video|voxcpm|moderation)/i;

/**
 * The chat models one of the workspace's own providers has, through its
 * OpenAI-compatible model list or its adapter. A 404 is a provider without a
 * list: the user enters the names.
 */
export async function listSavedProviderModels(workspaceId: string | null, providerId: string) {
  const endpoint = savedChatEndpoint(workspaceId, savedProviderRef(providerId)!);
  const { presetId, baseUrl, apiKey, registryId, customBaseUrl } = await usable(
    WHAT.chat,
    endpoint,
  );
  const adapter = serverLanguageModelAdapter(registryId);
  if (adapter) return adapterModels(adapter);
  if (
    !customBaseUrl &&
    getProviderPreset(presetId)?.capabilities.chat?.supportsModelDiscovery === false
  ) {
    throw noModelList();
  }

  if (!baseUrl) throw missing('Base URL is required');
  const catalogue = getProvider(registryId as ProviderId)?.curatedCatalogue;
  if (catalogue && !apiKey.trim()) throw missing('API key is required');
  const problem = await validateClientBaseUrl(baseUrl);
  if (problem) throw new ProviderCheckError('INVALID_REQUEST', 400, problem);
  try {
    const all = catalogue
      ? await fetchModels(baseUrl, apiKey, catalogue)
      : await fetchModels(baseUrl, apiKey);
    const models = catalogue
      ? [...new Set(all.filter((row) => row.eligible).map((row) => row.id))].map((id) => ({ id }))
      : all
          .filter(({ id }) => !NON_CHAT_PATTERN.test(id))
          .map(({ id, ownedBy }) => ({ id, ...(ownedBy ? { ownedBy } : {}) }));
    return {
      models,
      total: all.length,
      filtered: all.length - models.length,
    };
  } catch (error) {
    log.warn('Listing the models of a provider failed:', withoutKeys(String(error), { apiKey }));
    throw listFailure(error);
  }
}

/** No model list: the 404 tells the user to enter the names. */
function noModelList() {
  const message = 'This provider does not expose a model list';
  return new ProviderCheckError('PROVIDER_NOT_FOUND', 404, message);
}

function listFailure(error: unknown): ProviderCheckError {
  const upstream = (message: string) => new ProviderCheckError('UPSTREAM_ERROR', 502, message);
  if (error instanceof ModelListTooLargeError) {
    return upstream('The provider returned a model list that is too large');
  }
  if (error instanceof ModelFetchError) {
    const { status } = error;
    if (status >= 300 && status < 400) {
      return new ProviderCheckError('REDIRECT_NOT_ALLOWED', 403, 'Redirects are not allowed');
    }
    if (status === 401 || status === 403) {
      return new ProviderCheckError('PROVIDER_AUTH_FAILED', 403, KEY_REFUSED);
    }
    if (status === 404) {
      return noModelList();
    }
    if (status >= 200 && status < 300) {
      return upstream('The provider returned an invalid model list');
    }
    return upstream(
      `The provider rejected the model list request (HTTP ${Math.floor(status / 100)}xx)`,
    );
  }
  // Refused, unresolvable, timed-out and policy-blocked targets all get the
  // same answer.
  return new ProviderCheckError(
    'PROVIDER_UNREACHABLE',
    502,
    'Cannot connect to the provider, please check the Base URL',
  );
}

async function adapterModels(adapter: ServerLanguageModelAdapter) {
  const problem = adapter.problem();
  if (problem) throw actionRequired(problem, 'PROVIDER_DISABLED');
  try {
    const models = await adapter.listModels();
    return { models: models.map(({ id }) => ({ id })), total: models.length, filtered: 0 };
  } catch (error) {
    // An adapter's errors carry fixed, caller-facing messages.
    log.warn('Model listing failed:', error);
    const failure = providerActionRequired(error);
    if (failure) throw actionRequired(failure);
    const message = 'The provider could not list its models';
    throw new ProviderCheckError('UPSTREAM_ERROR', 502, message);
  }
}

/**
 * What the vendor of a token plan reports for the plan's saved key. Only one
 * of the workspace's own providers is asked about, and never one with a custom
 * endpoint: that is not the plan's vendor.
 */
export async function savedProviderQuota(
  workspaceId: string | null,
  providerId: string,
): Promise<PlanQuota> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const stored = workspaceId ? await readWorkspaceModelConfig(pool, workspaceId) : null;
  const providers = stored?.config.providers ?? {};
  const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
  return provider?.apiKey && !provider.baseUrl && hasPlanStatus(provider.preset)
    ? (await fetchPlanStatus(provider.preset, provider.apiKey)).quota
    : { status: 'unavailable' };
}
