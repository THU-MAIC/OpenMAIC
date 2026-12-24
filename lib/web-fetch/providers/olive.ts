import { OLIVE_API_BASE_URL } from '@/lib/config/olive';

import type { WebFetchProvider } from '../types';
import { extractWithToolsFetch } from './deepseek';

const trimmed = (baseUrl: string) => baseUrl.replace(/\/+$/, '');

/** Olive page reading. A 403 is not explained further: used-up credits answer with it too. */
export const olive: Extract<WebFetchProvider, { hosted: true }> = {
  id: 'olive',
  name: 'Olive',
  icon: '/logos/olive.svg',
  hosted: true,
  requiresApiKey: true,
  acceptsWorkspaceBaseUrl: (baseUrl) => trimmed(baseUrl) === OLIVE_API_BASE_URL,
  defaultBaseUrl: OLIVE_API_BASE_URL,
  resolveCredentials: (credentials = {}) => ({
    ...credentials,
    baseUrl: credentials.baseUrl ?? OLIVE_API_BASE_URL,
  }),
  extract: async (url, options) => {
    const credentials = olive.resolveCredentials(options.credentials);
    return extractWithToolsFetch(
      url,
      { ...options, credentials },
      { name: 'Olive', endpoint: `${trimmed(credentials.baseUrl!)}/tools/fetch` },
    );
  },
};
