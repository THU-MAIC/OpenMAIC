import { searchWithBaidu } from './baidu';
import { searchWithBocha } from './bocha';
import { searchWithBrave } from './brave';
import { searchWithClaude } from './claude';
import { searchWithDeepSeek } from './deepseek';
import { searchWithDoubao } from './doubao';
import { searchWithExa } from './exa';
import { searchWithFirecrawl } from './firecrawl';
import { searchWithKimi } from './kimi';
import { searchWithMiniMax } from './minimax';
import { searchWithSearxng } from './searxng';
import { searchWithTavily } from './tavily';
import type { WebSearchResult } from '@/lib/types/web-search';
import type { BaiduSubSources, WebSearchProviderId } from './types';
import {
  isRegisteredWebSearchProvider,
  REGISTERED_WEB_SEARCH_ADAPTERS,
} from './providers/registry';

export { formatSearchResultsAsContext } from './format';

export async function searchWeb(params: {
  providerId: WebSearchProviderId;
  query: string;
  apiKey?: string;
  maxResults?: number;
  baseUrl?: string;
  baiduSubSources?: BaiduSubSources;
  claudeModelId?: string;
  signal?: AbortSignal;
}): Promise<WebSearchResult> {
  const {
    providerId,
    query,
    apiKey = '',
    maxResults,
    baseUrl,
    baiduSubSources,
    claudeModelId,
    signal,
  } = params;

  const abortOptions = signal ? { signal } : {};

  if (isRegisteredWebSearchProvider(providerId)) {
    return REGISTERED_WEB_SEARCH_ADAPTERS[providerId]({
      query,
      apiKey,
      maxResults,
      baseUrl,
      ...abortOptions,
    });
  }

  switch (providerId) {
    case 'baidu':
      return searchWithBaidu({
        query,
        apiKey,
        maxResults,
        baseUrl,
        subSources: baiduSubSources,
        ...abortOptions,
      });
    case 'bocha':
      return searchWithBocha({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'brave':
      return searchWithBrave({
        query,
        apiKey: apiKey || undefined,
        maxResults,
        baseUrl,
        ...abortOptions,
      });
    case 'claude':
      return searchWithClaude({
        query,
        apiKey,
        modelId: claudeModelId,
        baseUrl,
        maxResults,
        ...abortOptions,
      });
    case 'deepseek':
      return searchWithDeepSeek({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'doubao':
      return searchWithDoubao({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'exa':
      return searchWithExa({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'firecrawl':
      return searchWithFirecrawl({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'kimi':
      return searchWithKimi({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'minimax':
      return searchWithMiniMax({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    case 'searxng':
      return searchWithSearxng({ query, maxResults, baseUrl, ...abortOptions });
    case 'tavily':
      return searchWithTavily({ query, apiKey, maxResults, baseUrl, ...abortOptions });
    default: {
      const exhaustive: never = providerId;
      throw new Error(`Unsupported web search provider: ${exhaustive}`);
    }
  }
}
