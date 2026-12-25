import { proxyFetch } from '@/lib/server/proxy-fetch';
import type { WebSearchResult } from '@/lib/types/web-search';

import { WEB_SEARCH_PROVIDERS } from './constants';
import { searchRefusal } from './errors';

interface OliveSearchResponse {
  results?: Array<{
    title?: string;
    url?: string;
    summary?: string;
    snippet?: string;
    content?: string;
  }>;
}

/** Olive search: `POST /tools/search { query }`. It has no result count to ask for. */
export async function searchWithOlive(params: {
  query: string;
  apiKey: string;
  maxResults?: number;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<WebSearchResult> {
  const { query, apiKey, maxResults = 10, signal } = params;
  const provider = WEB_SEARCH_PROVIDERS.olive;
  const baseUrl = (params.baseUrl || provider.defaultBaseUrl!).replace(/\/+$/, '');
  const startedAt = Date.now();
  const response = await proxyFetch(`${baseUrl}${provider.endpointPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw searchRefusal(
      'Olive',
      response.status,
      `Olive Web Search API error (${response.status}): ${text}`,
    );
  }
  const { results } = (await response.json()) as OliveSearchResponse;
  if (!Array.isArray(results)) throw new Error('Olive Web Search API returned no results field');
  const sources = results
    .map((item) => ({
      title: item.title || item.url || '',
      url: item.url || '',
      content: item.summary?.trim() || item.snippet?.trim() || item.content || '',
      score: 0,
    }))
    .filter((source) => source.url)
    .slice(0, Math.max(1, Math.floor(maxResults)));
  return { answer: '', sources, query, responseTime: (Date.now() - startedAt) / 1000 };
}
