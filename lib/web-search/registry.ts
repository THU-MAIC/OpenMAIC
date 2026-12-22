/**
 * Web search provider registry: the server-side composition root that pairs
 * each provider id with the adapter that executes it. `searchWeb` dispatches
 * through here so `lib/web-search/index.ts` stays free of vendor imports.
 *
 * Server-only: adapters carry Node-only dependencies and must never enter a
 * client bundle. The browser reads the catalog in `lib/web-search/constants`.
 */
import 'server-only';

import type { WebSearchResult } from '@/lib/types/web-search';
import { searchWithBaidu } from './baidu';
import { searchWithBocha } from './bocha';
import { searchWithBrave } from './brave';
import { searchWithClaude } from './claude';
import { searchWithDeepSeek } from './deepseek';
import { searchWithDoubao } from './doubao';
import { searchWithExa } from './exa';
import { searchWithFirecrawl } from './firecrawl';
import { searchWithJina } from './jina';
import { searchWithKimi } from './kimi';
import { searchWithMiniMax } from './minimax';
import { searchWithSearxng } from './searxng';
import { searchWithTavily } from './tavily';
import { searchWithTinyFish } from './tinyfish';
import type { WebSearchProviderId } from './types';

export interface WebSearchRequest {
  query: string;
  apiKey: string;
  maxResults?: number;
  baseUrl?: string;
  modelId?: string;
  signal?: AbortSignal;
}

export type WebSearchAdapter = (request: WebSearchRequest) => Promise<WebSearchResult>;

function standardAdapter(
  search: (params: {
    query: string;
    apiKey: string;
    maxResults?: number;
    baseUrl?: string;
    signal?: AbortSignal;
  }) => Promise<WebSearchResult>,
): WebSearchAdapter {
  return ({ query, apiKey, maxResults, baseUrl, signal }) =>
    search({
      query,
      apiKey,
      maxResults,
      baseUrl,
      ...(signal ? { signal } : {}),
    });
}

/** Composition root: one entry per catalog id, checked exhaustive by the type. */
export const WEB_SEARCH_REGISTRY: Readonly<Record<WebSearchProviderId, WebSearchAdapter>> = {
  baidu: standardAdapter(searchWithBaidu),
  bocha: standardAdapter(searchWithBocha),
  brave: ({ query, apiKey, maxResults, baseUrl, signal }) =>
    searchWithBrave({
      query,
      apiKey: apiKey || undefined,
      maxResults,
      baseUrl,
      ...(signal ? { signal } : {}),
    }),
  claude: ({ query, apiKey, maxResults, baseUrl, modelId, signal }) =>
    searchWithClaude({
      query,
      apiKey,
      modelId,
      baseUrl,
      maxResults,
      ...(signal ? { signal } : {}),
    }),
  deepseek: standardAdapter(searchWithDeepSeek),
  doubao: standardAdapter(searchWithDoubao),
  exa: standardAdapter(searchWithExa),
  firecrawl: standardAdapter(searchWithFirecrawl),
  jina: standardAdapter(searchWithJina),
  kimi: standardAdapter(searchWithKimi),
  minimax: standardAdapter(searchWithMiniMax),
  searxng: ({ query, maxResults, baseUrl, signal }) =>
    searchWithSearxng({
      query,
      maxResults,
      baseUrl,
      ...(signal ? { signal } : {}),
    }),
  tavily: standardAdapter(searchWithTavily),
  tinyfish: standardAdapter(searchWithTinyFish),
};

/**
 * The adapter for a provider id, or undefined when there is none. Only a
 * primitive string naming an own entry matches, as with a `switch` on it.
 */
export function getWebSearchAdapter(id: unknown): WebSearchAdapter | undefined {
  if (typeof id !== 'string' || !Object.hasOwn(WEB_SEARCH_REGISTRY, id)) return undefined;
  return WEB_SEARCH_REGISTRY[id as WebSearchProviderId];
}
