import { authorizeMediaModel } from '@/lib/server/model-config/media';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { resolveMediaSlot, type MediaConnection } from '@/lib/server/model-config/media';
import { SlotDisabledError, SlotUnassignedError } from '@/lib/server/model-config/runtime';
import type { searchWeb } from '@/lib/web-search';
import { WEB_SEARCH_PROVIDERS } from '@/lib/web-search/constants';
import type { WebSearchProviderId } from '@/lib/web-search/types';

const OFFICIAL_CLIENT_BASE_URLS: Partial<Record<WebSearchProviderId, string[]>> = {
  tavily: ['https://api.tavily.com', 'https://api.tavily.com/search'],
  exa: ['https://api.exa.ai', 'https://api.exa.ai/search'],
  firecrawl: ['https://api.firecrawl.dev', 'https://api.firecrawl.dev/v2/search'],
  bocha: [
    'https://api.bocha.cn',
    'https://api.bocha.cn/v1',
    'https://api.bocha.cn/v1/web-search',
    'https://api.bochaai.com',
    'https://api.bochaai.com/v1',
    'https://api.bochaai.com/v1/web-search',
  ],
  brave: [
    'https://search.brave.com',
    'https://search.brave.com/search',
    'https://api.search.brave.com',
  ],
  baidu: ['https://qianfan.baidubce.com'],
  // The bare root is accepted for convenience; the Claude adapter normalizes it
  // to the /v1 root, since the AI SDK appends "/messages" to the base URL.
  claude: ['https://api.anthropic.com', 'https://api.anthropic.com/v1'],
  kimi: [],
  deepseek: [],
  minimax: [
    'https://api.minimaxi.com',
    'https://api.minimaxi.com/v1',
    'https://api.minimaxi.com/v1/coding_plan',
    'https://api.minimaxi.com/v1/coding_plan/search',
    'https://api.minimax.io',
    'https://api.minimax.io/v1',
    'https://api.minimax.io/v1/coding_plan',
    'https://api.minimax.io/v1/coding_plan/search',
  ],
  doubao: ['https://open.feedcoopapi.com', 'https://open.feedcoopapi.com/search_api/web_search'],
  searxng: [],
};

/**
 * Base URLs that a built-in token plan writes into client settings are curated
 * in-repo endpoints too, so applying a plan never produces a rejected config.
 */
function tokenPlanClientBaseUrls(providerId: WebSearchProviderId): string[] {
  return TOKEN_PLAN_PRESETS.flatMap((preset) => {
    const target = preset.modalities.webSearch;
    return target?.providerId === providerId ? [target.baseUrl] : [];
  });
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function assertWebSearchProviderId(
  providerId: string | undefined,
): providerId is WebSearchProviderId {
  return !!providerId && providerId in WEB_SEARCH_PROVIDERS;
}

export function resolveSafeClientWebSearchBaseUrl(
  providerId: WebSearchProviderId,
  clientBaseUrl?: string,
): string | undefined {
  const trimmed = clientBaseUrl?.trim();
  if (!trimmed) return undefined;

  let normalized: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Invalid protocol');
    }
    normalized = normalizeBaseUrl(parsed.toString());
  } catch {
    throw new Error(`Unsupported ${WEB_SEARCH_PROVIDERS[providerId].name} base URL`);
  }

  const allowed = [
    ...(OFFICIAL_CLIENT_BASE_URLS[providerId] ?? []),
    ...(WEB_SEARCH_PROVIDERS[providerId].officialBaseUrls ?? []),
    ...tokenPlanClientBaseUrls(providerId),
  ].map(normalizeBaseUrl);
  if (!allowed.includes(normalized)) {
    throw new Error(`Unsupported ${WEB_SEARCH_PROVIDERS[providerId].name} base URL`);
  }
  return normalized;
}

/** What searchWeb needs besides the query. */
export type WebSearchConfig = Omit<Parameters<typeof searchWeb>[0], 'query' | 'apiKey'> & {
  apiKey: string;
};

/** Why a resolved web search provider cannot be used, in the route's terms. */
export class WebSearchConfigError extends Error {
  constructor(
    readonly code: 'MISSING_API_KEY' | 'MISSING_REQUIRED_FIELD' | 'INVALID_REQUEST',
    message: string,
    readonly providerId?: WebSearchProviderId,
  ) {
    super(message);
    this.name = 'WebSearchConfigError';
  }
}

/**
 * The search configuration for a resolved connection. A base URL from a
 * workspace provider is held to the same official endpoints as a client one
 * (SearXNG aside, which the workspace names itself and resolveMediaSlot checks).
 */
export function webSearchConfigFromConnection(connection: MediaConnection): WebSearchConfig {
  if (!assertWebSearchProviderId(connection.providerId)) {
    throw new WebSearchConfigError('INVALID_REQUEST', 'Unsupported web search provider');
  }
  const providerId = connection.providerId;
  const provider = WEB_SEARCH_PROVIDERS[providerId];
  const apiKey = connection.apiKey ?? '';
  if (provider.requiresApiKey && !apiKey) {
    throw new WebSearchConfigError(
      'MISSING_API_KEY',
      `${provider.name} API key is not configured.`,
      providerId,
    );
  }
  let baseUrl = connection.baseUrl;
  if (
    connection.origin === 'configuration' &&
    !connection.managed &&
    baseUrl &&
    // A provider the operator must point at (self-hosted search) has no
    // official endpoint to hold a user-typed one to.
    !provider.requiresBaseUrl
  ) {
    baseUrl = resolveSafeClientWebSearchBaseUrl(providerId, baseUrl);
  }
  if (provider.requiresBaseUrl && !baseUrl) {
    throw new WebSearchConfigError(
      'MISSING_REQUIRED_FIELD',
      `${provider.name} needs a base URL.`,
      providerId,
    );
  }
  const model = connection.modelId;
  authorizeMediaModel(connection, 'webSearch', model);
  return {
    providerId,
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { claudeModelId: model } : {}),
  };
}

/**
 * The web search connection from the workspace's resolved webSearch slot.
 * Throws what resolveMediaSlot throws (turned off, unassigned) and
 * WebSearchConfigError.
 */
export async function resolveWebSearchConnection(
  workspaceId: string | null,
): Promise<WebSearchConfig> {
  const connection = await resolveMediaSlot('webSearch', {
    workspaceId,
  });
  return webSearchConfigFromConnection(connection);
}

/**
 * {@link resolveWebSearchConnection} for work that simply skips search when it
 * is unavailable: undefined when the slot is off, unassigned or incomplete.
 * An invalid base URL still throws.
 */
export async function resolveClassroomWebSearchConfig(
  workspaceId: string | null,
): Promise<WebSearchConfig | undefined> {
  try {
    return await resolveWebSearchConnection(workspaceId);
  } catch (error) {
    if (error instanceof SlotDisabledError || error instanceof SlotUnassignedError)
      return undefined;
    if (error instanceof WebSearchConfigError && error.code !== 'INVALID_REQUEST') return undefined;
    throw error;
  }
}
