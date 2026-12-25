import { retiredProviderFieldsResponse } from '@/lib/server/retired-provider-fields';
import { NextRequest } from 'next/server';
import { createLogger } from '@/lib/logger';
import { getProviderPreset } from '@/lib/config/provider-presets';
import { providerActionResponse, apiError, apiSuccess } from '@/lib/server/api-response';
import { validateClientBaseUrl } from '@/lib/server/ssrf-guard';
import { fetchModels, ModelFetchError, ModelListTooLargeError } from '@/lib/server/model-fetch';
import {
  savedChatEndpoint,
  savedProviderRef,
  savedProviderResponse,
} from '@/lib/server/model-config/saved-provider';
import {
  serverLanguageModelAdapter,
  type ServerLanguageModelAdapter,
} from '@/lib/server/model-config/server-adapters';

const log = createLogger('ProbeModels');

/** Model ids that are not chat models — filtered out of probe results. */
const NON_CHAT_PATTERN = /(tts|asr|whisper|embedding|rerank|mineru|image|video|voxcpm|moderation)/i;

/** No /models endpoint — signal the UI (via 404) to use manual model entry. */
function noModelList() {
  return apiError('INVALID_REQUEST', 404, 'This provider does not expose a model list');
}

async function adapterModels(adapter: ServerLanguageModelAdapter) {
  const problem = adapter.problem();
  if (problem)
    return apiError(
      'PROVIDER_DISABLED',
      problem.statusCode,
      problem.message,
      undefined,
      problem.reason,
      problem.messageKey,
    );
  try {
    const models = await adapter.listModels();
    return apiSuccess({ models, total: models.length, filtered: 0 });
  } catch (error) {
    // An adapter's errors carry fixed, caller-facing messages.
    log.warn('Model listing failed:', error);
    const provider = providerActionResponse(error);
    if (provider) return provider;
    return apiError('UPSTREAM_ERROR', 502, 'The provider could not list its models');
  }
}

/**
 * POST /api/provider/probe-models
 *
 * Discovers the chat models a base URL + key exposes, via the OpenAI-compatible
 * /models endpoint (with multi-candidate fallback). Returns the lit-up list, or
 * a typed status so the UI can fall back to manual model entry.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const retired = retiredProviderFieldsResponse(body, ['baseUrl', 'apiKey', 'modelsUrl']);
  if (retired) return retired;
  if (!body || typeof body !== 'object') {
    return apiError('INVALID_REQUEST', 400, 'Invalid JSON body');
  }
  try {
    const ref = savedProviderRef((body as { provider?: unknown }).provider);
    if (!ref) return apiError('MISSING_REQUIRED_FIELD', 400, 'provider is required');
    const { presetId, baseUrl, apiKey, registryId } = await savedChatEndpoint(req, ref);
    const adapter = serverLanguageModelAdapter(registryId);
    if (adapter) return await adapterModels(adapter);
    if (getProviderPreset(presetId)?.capabilities.chat?.supportsModelDiscovery === false) {
      return noModelList();
    }

    if (!baseUrl) return apiError('MISSING_REQUIRED_FIELD', 400, 'Base URL is required');
    const baseUrlError = await validateClientBaseUrl(baseUrl);
    if (baseUrlError) return apiError('INVALID_REQUEST', 400, baseUrlError);

    const models = await fetchModels(baseUrl, apiKey || '');
    const chatModels = models.filter((m) => !NON_CHAT_PATTERN.test(m.id));

    return apiSuccess({
      models: chatModels.map((m) => ({ id: m.id, ownedBy: m.ownedBy })),
      total: models.length,
      filtered: models.length - chatModels.length,
    });
  } catch (error) {
    const refused = savedProviderResponse(error, 'language model');
    if (refused) return refused;
    // Only fixed messages reach the caller: the provider's body, parser output
    // and transport errors are logged server-side.
    log.warn('Model probe failed:', error);
    if (error instanceof ModelListTooLargeError) {
      return apiError(
        'UPSTREAM_ERROR',
        502,
        'The provider returned a model list that is too large',
      );
    }
    if (error instanceof ModelFetchError) {
      if (error.status >= 300 && error.status < 400) {
        return apiError('REDIRECT_NOT_ALLOWED', 403, 'Redirects are not allowed');
      }
      if (error.status === 401 || error.status === 403) {
        return apiError('INVALID_REQUEST', 401, 'API key is invalid or expired');
      }
      if (error.status === 404) {
        return noModelList();
      }
      if (error.status >= 200 && error.status < 300) {
        return apiError('UPSTREAM_ERROR', 502, 'The provider returned an invalid model list');
      }
      return apiError(
        'UPSTREAM_ERROR',
        502,
        `The provider rejected the model list request (HTTP ${Math.floor(error.status / 100)}xx)`,
      );
    }
    // Refused, unresolvable, timed-out and policy-blocked targets all get the
    // same answer.
    return apiError(
      'UPSTREAM_ERROR',
      502,
      'Cannot connect to the provider, please check the Base URL',
    );
  }
}
