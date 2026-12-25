import {
  retiredProviderFieldsResponse,
  hasRequestField,
} from '@/lib/server/retired-provider-fields';
import { NextRequest } from 'next/server';
import { resolveRequestOwner } from '@/lib/server/identity/resolve';
import {
  attachOwnerCookies,
  invalidOwnerCredentialResponse,
} from '@/lib/server/identity/with-owner';
import { createLogger } from '@/lib/logger';
import { providerActionResponse, apiError, apiSuccess } from '@/lib/server/api-response';
import {
  savedLanguageModel,
  savedProviderRef,
  savedProviderResponse,
} from '@/lib/server/model-config/saved-provider';
import { callLLM } from '@/lib/ai/llm';
import { upstreamHttpStatus } from '@/lib/server/llm-error-response';
import { answerForOwner } from '@/lib/server/service-calls/request';
const log = createLogger('Verify Model');

export async function POST(req: NextRequest) {
  const owner = await resolveRequestOwner(req);
  if (!owner.ok) return invalidOwnerCredentialResponse();
  const answer = await answerForOwner(req, owner.principal.ownerId, () => verify(req));
  return attachOwnerCookies(answer, owner.setCookies);
}

async function verify(req: NextRequest) {
  let model: string | undefined;
  try {
    const body = await req.json();
    const retired = retiredProviderFieldsResponse(body, [
      'apiKey',
      'baseUrl',
      'providerType',
      ...(!hasRequestField(body?.provider) ? ['model'] : []),
    ]);
    if (retired) return retired;
    model = body?.model;

    if (typeof model !== 'string' || !model.trim()) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'Model name is required');
    }

    // The settings test a saved provider by its id (`provider`, with `model`
    // its model id): the server's configuration supplies key and endpoint.
    let languageModel;
    let savedRef: string | undefined;
    try {
      savedRef = savedProviderRef(body.provider, model);
      if (savedRef) languageModel = (await savedLanguageModel(req, savedRef)).model;
    } catch (error) {
      const refused =
        providerActionResponse(error) ?? savedProviderResponse(error, 'language model');
      if (refused) return refused;
      return apiError(
        'INVALID_REQUEST',
        401,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!savedRef || !languageModel) {
      return apiError('INVALID_REQUEST', 400, 'Invalid provider id');
    }
    model = savedRef;

    // Send a minimal test message. Use the unified wrapper so compatible
    // providers can receive provider-specific request options.
    const { text } = await callLLM(
      {
        model: languageModel,
        prompt: 'Say "OK" if you can hear me.',
        maxOutputTokens: 64,
      },
      'verify-model',
      undefined,
      // Probe the exact model the user typed in — a fallback would report a
      // dead or mis-keyed model as healthy. The shared layer disables the
      // fallback for the 'verify-model' source automatically.
      { mode: 'disabled', enabled: false },
    );

    return apiSuccess({
      message: 'Connection successful',
      response: text,
    });
  } catch (error) {
    const provider = providerActionResponse(error);
    if (provider) return provider;
    log.error(`Model verification failed [model="${model ?? 'unknown'}"]:`, error);

    // Classify by the provider's HTTP status only. Error messages can carry the
    // provider's response body or transport detail, so they are logged above
    // and never returned.
    const status = upstreamHttpStatus(error);
    let errorMessage: string;
    if (status === 401 || status === 403) {
      errorMessage = 'API key is invalid or expired';
    } else if (status === 404) {
      errorMessage = 'Model not found or API endpoint error';
    } else if (status === 429) {
      errorMessage = 'API rate limit exceeded, please try again later';
    } else if (status !== undefined) {
      errorMessage = `API request failed (HTTP ${Math.floor(status / 100)}xx)`;
    } else {
      // Refused, unresolvable, timed-out, redirecting and policy-blocked
      // targets, and unreadable responses, all get the same answer.
      errorMessage = 'Cannot connect to API server, please check the Base URL';
    }

    return apiError('INTERNAL_ERROR', 500, errorMessage);
  }
}
