import { retiredProviderFieldsResponse } from '@/lib/server/retired-provider-fields';
import { NextRequest } from 'next/server';
import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import {
  isRejectedRedirectError,
  providerFetch,
  type ProviderFetchPolicy,
} from '@/lib/server/provider-fetch';
import {
  DEEPSEEK_OCR_DEFAULT_BASE,
  MINERU_CLOUD_DEFAULT_BASE,
  PDF_PROVIDERS,
} from '@/lib/pdf/constants';
import { verifyMiniCPMOCRConnection } from '@/lib/pdf/minicpm-ocr';
import { deepseekToolsEndpoint } from '@/lib/web-search/deepseek-endpoint';
import {
  savedMediaConnection,
  savedProviderRef,
  savedProviderResponse,
} from '@/lib/server/model-config/saved-provider';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';
import { runServiceCall } from '@/lib/server/service-calls/scope';

const log = createLogger('Verify PDF Provider');

// Probes of a caller-supplied base URL run under the operator address policy
// (the same one `validateClientBaseUrl` applied above: `allowLocalNetworks` unset
// falls back to ALLOW_LOCAL_NETWORKS), so a self-hosted provider on a local
// network still verifies when the operator opted in. A server-managed base URL
// is operator configuration and may reach a local network without the opt-in.
// The strict transport pins the connect address to the vetted DNS answers,
// closing the gap between validation and connect, and a 3xx is refused rather
// than followed.
function probePolicy(managed: boolean): ProviderFetchPolicy {
  return { allowLocalNetworks: managed ? true : undefined, rejectRedirects: true };
}

// Fixed messages: the probe target's body, status text and transport errors
// are logged server-side only and never echoed back to the caller.
const AUTH_FAILED_MESSAGE = 'Authentication failed, please check the API Key';
const CONNECTION_FAILED_MESSAGE = 'Cannot connect to server, please check the Base URL';

/** A MiniCPM-OCR probe failure: a rejected key, or a hosted endpoint that answers an error. */
function miniCPMOCRProbeFailure(reason: 'auth' | 'endpoint'): Response {
  return apiError(
    'INTERNAL_ERROR',
    500,
    reason === 'auth' ? AUTH_FAILED_MESSAGE : CONNECTION_FAILED_MESSAGE,
  );
}

/** MinerU Cloud: an authenticated call to the batch endpoint tells whether the token works. */
async function probeMinerUCloud(cloudBase: string, apiKey: string, managed: boolean) {
  const response = await providerFetch(
    `${cloudBase.replace(/\/+$/, '')}/extract-results/batch/test-connection`,
    {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    },
    probePolicy(managed),
  );
  // Only the status matters; release the connection without reading the body.
  await response.body?.cancel().catch(() => undefined);
  // Other responses (including 4xx for "batch not found") mean auth + connectivity works.
  if (response.status === 401 || response.status === 403) {
    log.warn(`MinerU Cloud probe rejected credentials [status=${response.status}]`);
    return apiError('INTERNAL_ERROR', 500, AUTH_FAILED_MESSAGE);
  }
  return apiSuccess({ message: 'Connection successful' });
}

/**
 * DeepSeek OCR: a request with no file is refused before any recognition (so
 * nothing is billed); 401/403 means the key is wrong, any other answer means
 * the key and the endpoint work, except 404 (a wrong base URL path).
 */
async function probeDeepSeekOCR(baseUrl: string, apiKey: string, managed: boolean) {
  const form = new FormData();
  form.set('purpose', 'rich_layout_recognition');
  const response = await providerFetch(
    deepseekToolsEndpoint(baseUrl, 'ocr'),
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(10000),
    },
    probePolicy(managed),
  );
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) {
    log.warn(`DeepSeek OCR probe rejected credentials [status=${response.status}]`);
    return apiError('INTERNAL_ERROR', 500, AUTH_FAILED_MESSAGE);
  }
  // A wrong path prefix answers 404 before the key is even checked.
  if (response.status === 404) {
    log.warn('DeepSeek OCR probe found no endpoint [status=404]');
    return apiError('INTERNAL_ERROR', 500, CONNECTION_FAILED_MESSAGE);
  }
  return apiSuccess({ message: 'Connection successful' });
}

/** A self-hosted service: any HTTP answer from its base URL means it is up. */
async function probeSelfHosted(baseUrl: string, apiKey: string | undefined, managed: boolean) {
  const headers: Record<string, string> = {};
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  const response = await providerFetch(
    baseUrl,
    { headers, signal: AbortSignal.timeout(10000) },
    probePolicy(managed),
  );
  await response.body?.cancel().catch(() => undefined);
  // MinerU's FastAPI root returns 404 (no root route), but the server is reachable.
  return apiSuccess({ message: 'Connection successful' });
}

/**
 * A saved document provider (the settings name it by id): the server's
 * configuration supplies the key, key pair and endpoint.
 */
async function verifySavedProvider(req: NextRequest, ref: string): Promise<Response> {
  let connection;
  try {
    connection = await savedMediaConnection(req, 'document', ref);
  } catch (error) {
    const refused = savedProviderResponse(error, 'document');
    if (refused) return refused;
    throw error;
  }
  const { providerId, apiKey, baseUrl, credentials, managed } = connection;
  if (providerId === 'alidocmind') {
    if (!credentials?.accessKeyId || !credentials.accessKeySecret) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'AliDocMind has no key pair configured');
    }
    const { verifyAliDocMindCredentials } = await import('@/lib/pdf/alidocmind-client');
    const result = await verifyAliDocMindCredentials({
      accessKeyId: credentials.accessKeyId,
      accessKeySecret: credentials.accessKeySecret,
      endpoint: baseUrl,
    });
    if (!result.ok) {
      return apiError('INVALID_CREDENTIALS', 400, `Authentication failed: ${result.error}`);
    }
    return apiSuccess({ message: 'Connection successful' });
  }
  if (providerId === 'mineru-cloud') {
    if (!apiKey) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'API Key is required for MinerU Cloud');
    }
    return probeMinerUCloud(baseUrl || MINERU_CLOUD_DEFAULT_BASE, apiKey, managed);
  }
  if (providerId === 'minicpm-ocr') {
    // The hosted API needs its key; an explicitly configured endpoint may be
    // a self-hosted web demo that takes none.
    if (!apiKey && !baseUrl) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'API Key is required for MiniCPM-OCR');
    }
    const result = await verifyMiniCPMOCRConnection({ apiKey, baseUrl, managed });
    if (!result.ok) return miniCPMOCRProbeFailure(result.reason);
    return apiSuccess({ message: 'Connection successful' });
  }
  if (providerId === 'deepseek-ocr') {
    if (!apiKey) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'API Key is required for DeepSeek OCR');
    }
    return probeDeepSeekOCR(baseUrl || DEEPSEEK_OCR_DEFAULT_BASE, apiKey, managed);
  }
  const endpoint = baseUrl || PDF_PROVIDERS[providerId as keyof typeof PDF_PROVIDERS]?.baseUrl;
  if (!endpoint) return apiError('MISSING_REQUIRED_FIELD', 400, 'Base URL is required');
  return probeSelfHosted(endpoint, apiKey, managed);
}

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handle(req));
}

async function handle(req: NextRequest): Promise<Response> {
  let providerId: string | undefined;
  try {
    const body = await req.json();
    const retired = retiredProviderFieldsResponse(body, [
      'providerId',
      'apiKey',
      'baseUrl',
      'accessKeyId',
      'accessKeySecret',
    ]);
    if (retired) return retired;
    if (body?.provider !== undefined) {
      const ref = savedProviderRef(body.provider);
      if (!ref) return apiError('MISSING_REQUIRED_FIELD', 400, 'Provider ID is required');
      providerId = ref;
      return await runServiceCall({ kind: 'document', purpose: 'connection-test' }, () =>
        verifySavedProvider(req, ref),
      );
    }
    return apiError('MISSING_REQUIRED_FIELD', 400, 'Provider ID is required');
  } catch (error) {
    log.error(`PDF provider verification failed [provider=${providerId ?? 'unknown'}]:`, error);

    if (isRejectedRedirectError(error)) {
      return apiError('REDIRECT_NOT_ALLOWED', 403, 'Redirects are not allowed');
    }
    // Refused, unresolvable, timed-out and policy-blocked targets all get the
    // same answer so the probe cannot be used to map internal services.
    return apiError('INTERNAL_ERROR', 500, CONNECTION_FAILED_MESSAGE);
  }
}
