/**
 * The check of a document service, each with the cheapest request of its own
 * that tells whether the key works. Part of `./provider-checks.ts`.
 */
import { createLogger } from '@/lib/logger';
import {
  DEEPSEEK_OCR_DEFAULT_BASE,
  MINERU_CLOUD_DEFAULT_BASE,
  PDF_PROVIDERS,
} from '@/lib/pdf/constants';
import { verifyMiniCPMOCRConnection } from '@/lib/pdf/minicpm-ocr';
import {
  isRejectedRedirectError,
  providerFetch,
  type ProviderFetchPolicy,
} from '@/lib/server/provider-fetch';
import { runServiceCall } from '@/lib/server/service-calls/scope';
import { deepseekToolsEndpoint } from '@/lib/web-search/deepseek-endpoint';
import { hostErrorCode, type ErrorCode } from '@/runtime/contract/schema/error-codes';

import type { MediaConnection } from './media';
import { missing, ProviderCheckError, withoutKeys } from './provider-check-error';

const log = createLogger('DocumentCheck');

const documentKeyRefused = () =>
  new ProviderCheckError(
    'PROVIDER_AUTH_FAILED',
    403,
    'Authentication failed, please check the API Key',
  );

const documentFailure = (code: ErrorCode, status: number) =>
  new ProviderCheckError(code, status, 'Cannot connect to server, please check the Base URL');

/** Whether a document service can be reached with its key. It recognizes nothing. */
export async function checkDocument(connection: MediaConnection) {
  try {
    await runServiceCall({ kind: 'document', purpose: 'connection-test' }, () =>
      probeDocument(connection),
    );
    return { message: 'Connection successful' };
  } catch (error) {
    if (error instanceof ProviderCheckError) throw error;
    log.error(
      `The document provider check failed [provider=${connection.providerId}]:`,
      withoutKeys(String(error), connection),
    );
    if (isRejectedRedirectError(error)) {
      throw new ProviderCheckError('REDIRECT_NOT_ALLOWED', 403, 'Redirects are not allowed');
    }
    // Refused, unresolvable, timed-out and policy-blocked targets all get the
    // same answer so the probe cannot be used to map internal services.
    throw documentFailure('PROVIDER_UNREACHABLE', 502);
  }
}

/** Throws unless the service can be reached with the key. */
async function probeDocument(connection: MediaConnection): Promise<void> {
  const { providerId, apiKey, baseUrl, credentials, managed } = connection;
  if (providerId === 'alidocmind') {
    if (!credentials?.accessKeyId || !credentials.accessKeySecret) {
      throw missing('AliDocMind has no key pair configured');
    }
    const { verifyAliDocMindCredentials } = await import('@/lib/pdf/alidocmind-client');
    const result = await verifyAliDocMindCredentials({
      accessKeyId: credentials.accessKeyId,
      accessKeySecret: credentials.accessKeySecret,
      endpoint: baseUrl,
    });
    if (!result.ok) {
      const message = withoutKeys(`Authentication failed: ${result.error}`, connection);
      throw new ProviderCheckError(hostErrorCode('INVALID_CREDENTIALS'), 400, message);
    }
    return;
  }
  if (providerId === 'mineru-cloud') {
    if (!apiKey) throw missing('API Key is required for MinerU Cloud');
    return probeMinerUCloud(baseUrl || MINERU_CLOUD_DEFAULT_BASE, apiKey, managed);
  }
  if (providerId === 'minicpm-ocr') {
    // The hosted API needs its key; an explicitly configured endpoint may be
    // a self-hosted web demo that takes none.
    if (!apiKey && !baseUrl) throw missing('API Key is required for MiniCPM-OCR');
    const result = await verifyMiniCPMOCRConnection({ apiKey, baseUrl, managed });
    if (result.ok) return;
    throw result.reason === 'auth' ? documentKeyRefused() : documentFailure('UPSTREAM_ERROR', 502);
  }
  if (providerId === 'deepseek-ocr') {
    if (!apiKey) throw missing('API Key is required for DeepSeek OCR');
    return probeDeepSeekOCR(baseUrl || DEEPSEEK_OCR_DEFAULT_BASE, apiKey, managed);
  }
  const endpoint = baseUrl || PDF_PROVIDERS[providerId as keyof typeof PDF_PROVIDERS]?.baseUrl;
  if (!endpoint) throw missing('Base URL is required');
  // Any HTTP answer means a self-hosted service is up: MinerU's FastAPI root
  // answers 404 (no root route).
  await probe(endpoint, apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}, managed);
}

/**
 * One request to a document service; only the status matters. A server-managed
 * base URL is operator configuration and may reach a local network without the
 * opt-in; any other runs under the operator's address policy
 * (`allowLocalNetworks` unset falls back to ALLOW_LOCAL_NETWORKS). The strict
 * transport pins the connect address to the vetted DNS answers, and a 3xx is
 * refused rather than followed.
 */
async function probe(url: string, init: RequestInit, managed: boolean): Promise<number> {
  const policy: ProviderFetchPolicy = {
    allowLocalNetworks: managed ? true : undefined,
    rejectRedirects: true,
  };
  const response = await providerFetch(
    url,
    { ...init, signal: AbortSignal.timeout(10000) },
    policy,
  );
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

const refusesKey = (status: number) => status === 401 || status === 403;

/** An authenticated call to the batch endpoint tells whether the token works. */
async function probeMinerUCloud(cloudBase: string, apiKey: string, managed: boolean) {
  const status = await probe(
    `${cloudBase.replace(/\/+$/, '')}/extract-results/batch/test-connection`,
    { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } },
    managed,
  );
  // Any other answer (including 4xx for "batch not found") means that it does.
  if (refusesKey(status)) throw documentKeyRefused();
}

/**
 * A request with no file is refused before any recognition (so nothing is
 * billed); 401/403 means the key is wrong, any other answer means the key and
 * the endpoint work, except 404 (a wrong base URL path).
 */
async function probeDeepSeekOCR(baseUrl: string, apiKey: string, managed: boolean) {
  const body = new FormData();
  body.set('purpose', 'rich_layout_recognition');
  const status = await probe(
    deepseekToolsEndpoint(baseUrl, 'ocr'),
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      body,
    },
    managed,
  );
  if (refusesKey(status)) throw documentKeyRefused();
  // A wrong path prefix answers 404 before the key is even checked.
  if (status === 404) throw documentFailure('PROVIDER_NOT_FOUND', 404);
}
