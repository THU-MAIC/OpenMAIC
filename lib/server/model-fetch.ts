/**
 * Model-list fetching for OpenAI-compatible providers.
 *
 * Ported from cc-switch `src-tauri/src/services/model_fetch.rs`. The core value
 * is `buildModelsUrlCandidates`: token-plan / aggregator base URLs come in many
 * shapes, so we generate an ordered candidate list (with an Anthropic-compat
 * suffix-strip fallback) and try each until one returns a model list.
 */

import { z } from 'zod';

import { appAttributionHeaders } from '@/lib/config/app-attribution';
import { createLogger } from '@/lib/logger';
import { DownloadSizeLimitError, readResponseBodyWithLimit } from '@/lib/media/bounded-download';
import { createProviderFetch, isRejectedRedirectError } from '@/lib/server/provider-fetch';

const log = createLogger('ModelFetch');

/**
 * Ceiling on a decoded model list. The largest public catalogs list a few
 * hundred models in well under a megabyte, so this leaves generous headroom.
 */
export const MAX_MODEL_LIST_BYTES = 8 * 1024 * 1024;

/** The `fetch`-shaped transport one candidate request is issued with. */
export type ModelFetchTransport = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Default transport: the strict provider fetch under the operator address
 * policy (the one the probe route validated the URL against:
 * `allowLocalNetworks` unset falls back to ALLOW_LOCAL_NETWORKS). The connect
 * address is pinned to the vetted DNS answers and a 3xx is refused.
 */
const pinnedModelsFetch: ModelFetchTransport = createProviderFetch({
  allowLocalNetworks: undefined,
  rejectRedirects: true,
  maxResponseBytes: MAX_MODEL_LIST_BYTES,
});

/** A model id discovered from a provider's /models endpoint. */
export interface FetchedModel {
  id: string;
  ownedBy?: string;
  eligible?: boolean;
}

/**
 * Known "Anthropic-compatible subpath" suffixes. When a base URL ends with one
 * of these, candidates also include the suffix-stripped root + /v1/models and
 * /models. Ordered longest-first so `/api/anthropic` wins over `/anthropic`.
 */
const KNOWN_COMPAT_SUFFIXES = [
  '/api/claudecode',
  '/api/anthropic',
  '/apps/anthropic',
  '/api/coding',
  '/claudecode',
  '/anthropic',
  '/step_plan',
  '/coding',
  '/claude',
] as const;

const FETCH_TIMEOUT_MS = 15_000;
// Preserve the existing per-attempt allowance, with one retry and a finite
// budget shared by every candidate and attempt in a discovery operation.
const DISCOVERY_TIMEOUT_MS = 2 * FETCH_TIMEOUT_MS;

function discoveryTimeout(): DOMException {
  return new DOMException('Model discovery timed out', 'TimeoutError');
}

/** Whether the URL's last path segment is an OpenAI-style version segment `/v{N}`. */
function endsWithVersionSegment(url: string): boolean {
  const last = url.split('/').pop() ?? '';
  if (!last.startsWith('v')) return false;
  const digits = last.slice(1);
  return digits.length > 0 && /^\d+$/.test(digits);
}

/** If the URL ends with a known compat suffix, returns the stripped remainder. */
function stripCompatSuffix(baseUrl: string): string | null {
  for (const suffix of KNOWN_COMPAT_SUFFIXES) {
    if (baseUrl.endsWith(suffix)) {
      return baseUrl.slice(0, baseUrl.length - suffix.length);
    }
  }
  return null;
}

/**
 * Builds the ordered list of candidate `/models` URLs for a base URL.
 *
 * Order:
 * 1. `modelsUrlOverride` (if provided) — sole candidate
 * 2. `{base}/v1/models`; or `{base}/models` when base ends in a version segment
 *    (`/v1`, `.../paas/v4`), plus `{base}/v1/models` fallback when that segment
 *    is not `/v1`
 * 3. If base hits a known Anthropic-compat suffix, the stripped root +
 *    `/v1/models` and `/models`
 *
 * Deduped, order-preserving. Throws on an empty base URL.
 */
export function buildModelsUrlCandidates(
  baseUrl: string,
  opts: { modelsUrlOverride?: string } = {},
): string[] {
  const override = opts.modelsUrlOverride?.trim();
  if (override) return [override];

  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Base URL is empty');

  const candidates: string[] = [];

  if (endsWithVersionSegment(trimmed)) {
    candidates.push(`${trimmed}/models`);
    if (!trimmed.endsWith('/v1')) {
      candidates.push(`${trimmed}/v1/models`);
    }
  } else {
    candidates.push(`${trimmed}/v1/models`);
  }

  const stripped = stripCompatSuffix(trimmed);
  if (stripped) {
    const root = stripped.replace(/\/+$/, '');
    if (root && root.includes('://')) {
      candidates.push(`${root}/v1/models`);
      candidates.push(`${root}/models`);
    }
  }

  // Linear dedupe preserving first occurrence (≤4 candidates).
  return candidates.filter((url, i) => candidates.indexOf(url) === i);
}

const modelsApiResponse = z.object({
  data: z.array(
    z.looseObject({
      id: z.string().min(1),
      owned_by: z.string().optional().catch(undefined),
    }),
  ),
});

type ModelsApiResponse = z.infer<typeof modelsApiResponse>;

/**
 * Fetches the model list by trying each candidate URL in order. A 404/405 means
 * "wrong path" and moves on to the next candidate; any other non-2xx is returned
 * as a {@link ModelFetchError} immediately (e.g. 401 = bad key), carrying the
 * status but never the provider's body.
 *
 * Throws on network failure or when all candidates 404. The caller (probe route)
 * is responsible for SSRF validation of `baseUrl` before calling this.
 */
export async function fetchModels(
  baseUrl: string,
  apiKey: string,
  opts: {
    modelsUrlOverride?: string;
    fetchImpl?: ModelFetchTransport;
    accepts?: (row: Record<string, unknown>) => boolean;
  } = {},
): Promise<FetchedModel[]> {
  const candidates = buildModelsUrlCandidates(baseUrl, opts);
  const fetchImpl = opts.fetchImpl ?? pinnedModelsFetch;

  const deadline = Date.now() + DISCOVERY_TIMEOUT_MS;
  let retried = false;

  for (const url of candidates) {
    let body: ModelsApiResponse | null;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw discoveryTimeout();
      try {
        body = await fetchModelsCandidate(
          fetchImpl,
          url,
          apiKey,
          Math.min(FETCH_TIMEOUT_MS, remaining),
        );
        break;
      } catch (error) {
        // HTTP errors and malformed JSON are terminal. Only a transport failure
        // or our deadline gets one retry, shared across all candidate URLs.
        if (
          retried ||
          Date.now() >= deadline ||
          !(
            error instanceof TypeError ||
            (error instanceof DOMException && error.name === 'TimeoutError')
          )
        ) {
          throw error;
        }
        retried = true;
      }
    }
    if (body === null) continue;
    return body.data
      .map((m) => ({
        id: m.id,
        ownedBy: m.owned_by,
        ...(opts.accepts ? { eligible: opts.accepts(m) } : {}),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  throw new ModelFetchError(404, `No /models endpoint found (tried: ${candidates.join(', ')})`);
}

/**
 * The timer owns the entire finite response, including the JSON read. Errors
 * carry the status only: the provider's body is never read on failure, so it
 * cannot reach the caller.
 */
async function fetchModelsCandidate(
  fetchImpl: ModelFetchTransport,
  url: string,
  apiKey: string,
  timeoutMs: number,
): Promise<ModelsApiResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(discoveryTimeout()), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...appAttributionHeaders(url),
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      // The strict transport refuses a 3xx instead of returning it; the hop's
      // status is not reported, so any 3xx code maps to the same contract.
      if (isRejectedRedirectError(error)) {
        throw new ModelFetchError(302, 'Redirects are not allowed');
      }
      throw error;
    }
    if (res.status >= 300 && res.status < 400) {
      throw new ModelFetchError(res.status, 'Redirects are not allowed');
    }
    if (res.ok) {
      let json: unknown;
      try {
        // Bounded here as well as in the default transport, so an injected
        // transport cannot reintroduce an unbounded read.
        const bytes = await readResponseBodyWithLimit(res, {
          maxBytes: MAX_MODEL_LIST_BYTES,
          label: 'Model list',
        });
        json = JSON.parse(new TextDecoder().decode(bytes));
      } catch (error) {
        if (error instanceof DownloadSizeLimitError) {
          log.warn(`Model list response exceeded the ${error.maxBytes}-byte limit`);
          throw new ModelListTooLargeError(res.status);
        }
        if (controller.signal.aborted) throw error;
        // A SyntaxError quotes a snippet of the body; report the status only.
        throw new ModelFetchError(res.status, 'The model list response is not valid JSON');
      }
      const parsed = modelsApiResponse.safeParse(json);
      if (!parsed.success) {
        throw new ModelFetchError(res.status, 'The model list response is invalid');
      }
      return parsed.data;
    }
    if (res.status === 404 || res.status === 405) return null;
    throw new ModelFetchError(res.status, `HTTP ${res.status}`);
  } catch (error) {
    if (error instanceof ModelFetchError) throw error;
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    // Release unread redirect/error bodies before trying another endpoint.
    controller.abort();
  }
}

/** Error carrying the upstream HTTP status so the route can map it (401 vs 404). */
export class ModelFetchError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ModelFetchError';
  }
}

/** The model list was larger than {@link MAX_MODEL_LIST_BYTES}; not retried. */
export class ModelListTooLargeError extends ModelFetchError {
  constructor(status: number) {
    super(status, 'The model list response is too large');
    this.name = 'ModelListTooLargeError';
  }
}
