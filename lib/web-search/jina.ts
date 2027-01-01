/**
 * Jina AI Web Search integration.
 *
 * Uses Jina Search (`POST https://s.jina.ai/`) with `X-Respond-With: no-content`
 * so search returns auditable snippets without scraping full result pages.
 * Shares the `jina` provider (one API key) with Jina Reader web fetch.
 * Docs: https://jina.ai/reader
 */

import { proxyFetch } from '@/lib/server/proxy-fetch';
import type { WebSearchResult, WebSearchSource } from '@/lib/types/web-search';
import { JINA_SEARCH_DEFAULT_BASE_URL, jinaEndpoint } from './jina-endpoint';
import { normalizeWebSearchQuery } from './utils';
import { searchRefusal } from './errors';

function mapJinaResult(result: unknown, index: number): WebSearchSource | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const item = result as Record<string, unknown>;
  const url = typeof item.url === 'string' ? item.url.trim() : '';
  if (!url) return undefined;

  const description = typeof item.description === 'string' ? item.description.trim() : '';
  const content = typeof item.content === 'string' ? item.content : '';
  const excerpt = description || content;
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : url;
  return {
    title,
    url,
    content: excerpt.replace(/\s+/g, ' ').trim(),
    score: Number(Math.max(0, 1 - index * 0.05).toFixed(2)),
  };
}

export async function searchWithJina(params: {
  query: string;
  apiKey: string;
  maxResults?: number;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<WebSearchResult> {
  const { query: rawQuery, maxResults = 5, baseUrl, signal } = params;
  const apiKey = params.apiKey.trim();
  if (!apiKey) throw new Error('Jina AI Web Search requires an API key');
  if (/[\r\n]/.test(apiKey)) throw new Error('Invalid Jina AI API key');
  const query = normalizeWebSearchQuery(rawQuery);
  if (!query) throw new Error('Jina AI Web Search requires a nonempty query');
  const num = Number.isFinite(maxResults) ? Math.max(1, Math.min(Math.floor(maxResults), 20)) : 5;
  const startedAt = Date.now();

  const res = await proxyFetch(jinaEndpoint(baseUrl || JINA_SEARCH_DEFAULT_BASE_URL, 'search'), {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-Respond-With': 'no-content',
    },
    body: JSON.stringify({
      q: query,
      num,
    }),
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    // Do not relay vendor messages, which can echo credentials or request data.
    throw searchRefusal('Jina AI', res.status, `Jina AI API error (HTTP ${res.status})`);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new Error('Invalid Jina AI search JSON response');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid Jina AI search response');
  }
  const { code, data } = payload as { code?: unknown; data?: unknown };
  if (typeof code === 'number' && code >= 400) {
    throw searchRefusal('Jina AI', code, `Jina AI API error (HTTP ${code})`);
  }
  if (code !== undefined && code !== 200) {
    throw new Error('Invalid Jina AI search response');
  }
  if (data !== undefined && data !== null && !Array.isArray(data)) {
    throw new Error('Invalid Jina AI search response');
  }

  const rawResults = Array.isArray(data) ? data : [];
  const sources = rawResults
    .map((result, index) => mapJinaResult(result, index))
    .filter((source): source is WebSearchSource => !!source)
    .slice(0, num);

  return {
    answer: '',
    sources,
    query,
    responseTime: (Date.now() - startedAt) / 1000,
  };
}
