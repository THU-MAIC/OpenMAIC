/**
 * TinyFish Web Search integration.
 *
 * Uses TinySearch (`GET https://api.search.tinyfish.ai`), which returns ranked
 * results with title, URL and snippet. The API has no result-count parameter,
 * so results are trimmed to `maxResults` here.
 * Docs: https://docs.tinyfish.ai/tinysearch/api/search
 */

import { proxyFetch } from '@/lib/server/proxy-fetch';
import type { WebSearchResult, WebSearchSource } from '@/lib/types/web-search';
import { TINYFISH_SEARCH_DEFAULT_BASE_URL } from './tinyfish-endpoint';
import { normalizeWebSearchQuery } from './utils';

/** Identifies OpenMAIC traffic to TinyFish; carries no user data. */
const TINYFISH_CLIENT_NAME = 'openmaic';

function buildTinyFishSearchUrl(baseUrl: string | undefined, query: string): string {
  const url = new URL(baseUrl?.trim() || TINYFISH_SEARCH_DEFAULT_BASE_URL);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error('Invalid TinyFish API base URL');
  }
  url.searchParams.set('query', query);
  return url.href;
}

function mapTinyFishResult(result: unknown, index: number): WebSearchSource | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const item = result as Record<string, unknown>;
  const url = typeof item.url === 'string' ? item.url.trim() : '';
  if (!url) return undefined;

  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : url;
  const snippet = typeof item.snippet === 'string' ? item.snippet : '';
  return {
    title,
    url,
    content: snippet.replace(/\s+/g, ' ').trim(),
    score: Number(Math.max(0, 1 - index * 0.05).toFixed(2)),
  };
}

export async function searchWithTinyFish(params: {
  query: string;
  apiKey: string;
  maxResults?: number;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<WebSearchResult> {
  const { query: rawQuery, maxResults = 5, baseUrl, signal } = params;
  const apiKey = params.apiKey.trim();
  if (!apiKey) throw new Error('TinyFish Web Search requires an API key');
  if (/[\r\n]/.test(apiKey)) throw new Error('Invalid TinyFish API key');
  const query = normalizeWebSearchQuery(rawQuery);
  if (!query) throw new Error('TinyFish Web Search requires a nonempty query');
  const limit = Number.isFinite(maxResults) ? Math.max(1, Math.floor(maxResults)) : 5;
  const startedAt = Date.now();

  const res = await proxyFetch(buildTinyFishSearchUrl(baseUrl, query), {
    method: 'GET',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'X-API-Key': apiKey,
      'X-TF-Client-Name': TINYFISH_CLIENT_NAME,
    },
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    // Do not relay vendor messages, which can echo credentials or request data.
    throw new Error(`TinyFish API error (HTTP ${res.status})`);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new Error('Invalid TinyFish search JSON response');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid TinyFish search response');
  }
  const { results } = payload as { results?: unknown };
  if (results !== undefined && results !== null && !Array.isArray(results)) {
    throw new Error('Invalid TinyFish search response');
  }

  const sources = (Array.isArray(results) ? results : [])
    .map((result, index) => mapTinyFishResult(result, index))
    .filter((source): source is WebSearchSource => !!source)
    .slice(0, limit);

  return {
    answer: '',
    sources,
    query,
    responseTime: (Date.now() - startedAt) / 1000,
  };
}
