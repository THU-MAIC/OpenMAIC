/**
 * AI Provider Type Definitions
 */

/**
 * Built-in provider IDs
 */
export type BuiltInProviderId =
  | 'openai'
  | 'azure'
  | 'atlascloud'
  | 'anthropic'
  | 'bedrock'
  | 'google'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'minimax'
  | 'glm'
  | 'siliconflow'
  | 'doubao'
  | 'openrouter'
  | 'unbound'
  | 'grok'
  | 'tencent-hunyuan'
  | 'xiaomi'
  | 'tokendance'
  | 'olive'
  | 'lemonade'
  | 'ollama'
  | 'chatgpt-plan';

/**
 * Provider ID (built-in or custom)
 * For custom providers, use string literals prefixed with "custom-"
 */
export type ProviderId = BuiltInProviderId | `custom-${string}`;

/**
 * Provider API types
 */
export type ProviderType = 'openai' | 'azure' | 'anthropic' | 'bedrock' | 'google';

export type ThinkingControlType =
  | 'none'
  | 'toggle'
  | 'toggle-budget'
  | 'effort'
  | 'level'
  | 'mode'
  | 'budget-only';

export type ThinkingMode = 'default' | 'disabled' | 'enabled' | 'auto';
export const THINKING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;
export type ThinkingEffort = (typeof THINKING_EFFORTS)[number];
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export type ThinkingRequestAdapter =
  | 'none'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'qwen'
  | 'deepseek'
  | 'kimi'
  | 'glm'
  | 'siliconflow'
  | 'doubao'
  | 'openrouter'
  | 'hunyuan'
  | 'xiaomi'
  | 'lemonade';

/**
 * Describes a model's thinking/reasoning API control capability.
 * Models without thinking support simply omit this field from capabilities.
 */
export interface ThinkingCapability {
  /** Which UI control should be rendered for this model. */
  control?: ThinkingControlType;
  /** Which provider-specific adapter maps the unified config to request params. */
  requestAdapter?: ThinkingRequestAdapter;
  /** Default mode when OpenMAIC does not send an explicit config. */
  defaultMode?: ThinkingMode;
  /** Allowed effort values for effort-based models. */
  effortValues?: ThinkingEffort[];
  /** Default effort for effort-based models. */
  defaultEffort?: ThinkingEffort;
  /** Allowed level values for level-based models. */
  levelValues?: ThinkingLevel[];
  /** Default level for level-based models. */
  defaultLevel?: ThinkingLevel;
  /** Allowed budget range for budget-based models. */
  budgetRange?: {
    min: number;
    max: number;
    step?: number;
    allowDynamic?: boolean;
    disableValue?: number;
  };
  /** Default token budget used when the user enables thinking without a value. */
  defaultBudgetTokens?: number;
  /** Anthropic-specific thinking transport metadata. */
  anthropicThinking?: {
    type: 'adaptive' | 'enabled';
    budgetByEffort?: Partial<Record<ThinkingEffort, number>>;
  };
  /** Can thinking be fully disabled via API? */
  toggleable?: boolean;
  /** Can thinking budget/effort intensity be adjusted? */
  budgetAdjustable?: boolean;
  /** Is thinking enabled by default (when no config is passed)? */
  defaultEnabled?: boolean;
}

/**
 * Unified thinking configuration for LLM calls.
 * The adapter maps this to provider-specific providerOptions.
 */
export interface ThinkingConfig {
  /** Modern mode control. Kept separate from legacy enabled for provider APIs with auto/default. */
  mode?: ThinkingMode;
  /** Discrete reasoning effort used by OpenAI/OpenRouter-style APIs. */
  effort?: ThinkingEffort;
  /** Discrete thinking level used by Gemini 3-style APIs. */
  level?: ThinkingLevel;
  /**
   * Whether thinking should be enabled.
   * - true: enable (use model default or specified budget)
   * - false: disable (adapter uses best-effort for non-toggleable models)
   * - undefined: use model default behavior
   */
  enabled?: boolean;
  /**
   * Budget hint in tokens. Only used when enabled=true or undefined.
   * Adapter maps to closest supported value per provider.
   */
  budgetTokens?: number;
  /** Provider-specific option for APIs that can suppress reasoning text from responses. */
  excludeReasoningOutput?: boolean;
}

/**
 * Model information
 */
export interface ModelInfo {
  id: string;
  name: string;
  contextWindow?: number;
  outputWindow?: number;
  capabilities?: {
    streaming?: boolean;
    tools?: boolean;
    vision?: boolean;
    thinking?: ThinkingCapability;
  };
  /**
   * Where this model entry came from. `'probed'` marks entries auto-discovered
   * by fetching the provider's /models endpoint — these are replaced wholesale
   * on a re-fetch (after a base-URL/key change) instead of accumulating stale
   * ids. Catalog and manually-added models leave this unset and are preserved.
   */
  source?: 'probed' | 'manual';
}

/**
 * Provider configuration
 */
export interface ProviderConfig {
  id: ProviderId;
  name: string;
  type: ProviderType;
  defaultBaseUrl?: string;
  /** Example shown in the Base URL input when no safe default exists. */
  baseUrlPlaceholder?: string;
  /** Whether this provider exposes a usable model-discovery endpoint. */
  supportsModelDiscovery?: boolean;
  /** Only exact catalogue ids on the official endpoint. Workspace discovery
   * intersects the catalogue with this account's supported models. */
  curatedCatalogue?: {
    accepts: (row: Record<string, unknown>) => boolean;
  };
  /**
   * Known alternate base URLs for this provider (e.g. regional endpoints).
   * Rendered in the settings UI as quick-select chips under the base URL input.
   */
  alternateBaseUrls?: { label: string; url: string }[];
  requiresApiKey: boolean;
  /**
   * The server signs in to an account for this provider and builds its models
   * itself (`lib/server/model-config/server-adapters.ts`): `getModel` refuses
   * it, and settings show the account's sign-in instead of a key and endpoint.
   */
  serverAdapter?: {
    /** Where the account owner reviews the account's usage. */
    usageUrl: string;
  };
  /**
   * The provider keeps no state between requests, so a tool follow-up sends
   * the earlier reasoning items back (`preservesReasoning`).
   */
  replaysReasoning?: true;
  icon?: string;
  models: ModelInfo[];
}

/**
 * Model configuration for API calls
 */
export interface ModelConfig {
  providerId: ProviderId;
  modelId: string;
  apiKey: string;
  baseUrl?: string;
  proxy?: string; // Optional: HTTP proxy URL for this provider
  providerType?: ProviderType; // Optional: for custom providers on server-side
  /**
   * Whether the call needs a key, when the caller's configuration says so
   * (a self-hosted OpenAI-compatible server needs none, although the
   * registry entry it rides on does). Omitted: the registry decides.
   */
  requiresApiKey?: boolean;
  /**
   * Optional server-side fetch implementation used for the model's outbound
   * requests (e.g. a wrapper that re-validates redirect hops). When omitted the
   * global fetch is used. Never set by client-side consumers.
   */
  fetchImpl?: typeof fetch;
  /**
   * Put around whatever sends the model's requests: `fetchImpl`, the global
   * fetch or a provider's proxy. Never set by client-side consumers.
   */
  wrapFetch?: (send: typeof fetch) => typeof fetch;
}
