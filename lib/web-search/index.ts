import 'server-only';

import type { WebSearchResult } from '@/lib/types/web-search';
import { getWebSearchAdapter } from './registry';
import type { WebSearchProviderId } from './types';

export { formatSearchResultsAsContext } from './format';

export async function searchWeb(params: {
  providerId: WebSearchProviderId;
  query: string;
  apiKey?: string;
  maxResults?: number;
  baseUrl?: string;
  claudeModelId?: string;
  signal?: AbortSignal;
}): Promise<WebSearchResult> {
  const adapter = getWebSearchAdapter(params.providerId);
  if (!adapter) {
    throw new Error(`Unsupported web search provider: ${params.providerId}`);
  }

  return adapter({
    query: params.query,
    apiKey: params.apiKey ?? '',
    maxResults: params.maxResults,
    baseUrl: params.baseUrl,
    modelId: params.claudeModelId,
    ...(params.signal ? { signal: params.signal } : {}),
  });
}
