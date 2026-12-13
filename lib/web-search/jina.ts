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

type JinaSearchResult = {
  title?: string | null;
  url?: string | null;
  description?: string | null;
  content?: string | null;
};

function mapJinaResult(result: JinaSearchResult, index: number): WebSearchSource | undefined {
  const url = (result.url || '').trim();
  if (!url) return undefined;

  const excerpt = result.description?.trim() ? result.description : result.content || '';
  return {
    title: result.title?.trim() || url,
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
  const { query: rawQuery, apiKey, maxResults = 5, baseUrl, signal } = params;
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
    throw new Error(`Jina AI API error (HTTP ${res.status})`);
  }

  let data: { code?: unknown; data?: unknown };
  try {
    data = (await res.json()) as { code?: unknown; data?: unknown };
  } catch {
    throw new Error('Invalid Jina AI search JSON response');
  }
  if (typeof data?.code === 'number' && data.code >= 400) {
    throw new Error(`Jina AI API error (HTTP ${data.code})`);
  }

  const rawResults = Array.isArray(data?.data) ? (data.data as JinaSearchResult[]) : [];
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
