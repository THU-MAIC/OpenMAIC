import type { WebSearchResult } from '@/lib/types/web-search';
import { searchWithContextDev } from '../contextdev';
import type { WebSearchProviderId } from '../types';

type WebSearchAdapter = (params: {
  query: string;
  apiKey: string;
  maxResults?: number;
  baseUrl?: string;
  signal?: AbortSignal;
}) => Promise<WebSearchResult>;

export const REGISTERED_WEB_SEARCH_ADAPTERS = {
  contextdev: searchWithContextDev,
} satisfies Partial<Record<WebSearchProviderId, WebSearchAdapter>>;

export function isRegisteredWebSearchProvider(
  providerId: WebSearchProviderId,
): providerId is keyof typeof REGISTERED_WEB_SEARCH_ADAPTERS {
  return Object.hasOwn(REGISTERED_WEB_SEARCH_ADAPTERS, providerId);
}
