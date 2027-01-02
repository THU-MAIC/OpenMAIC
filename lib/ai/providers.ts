/**
 * Unified AI Provider Configuration
 *
 * Supports multiple AI providers through Vercel AI SDK:
 * - OpenAI (native)
 * - Anthropic Claude (native)
 * - Amazon Bedrock (native)
 * - Google Gemini (native)
 * - MiniMax (Anthropic-compatible, recommended by official)
 * - OpenAI-compatible providers (DeepSeek, Qwen, Kimi, GLM, SiliconFlow, Doubao, Tencent, Xiaomi, Lemonade, etc.)
 *
 * Sources:
 * - https://platform.openai.com/docs/models
 * - https://platform.claude.com/docs/en/about-claude/models/overview
 * - https://ai.google.dev/gemini-api/docs/models
 * - https://api-docs.deepseek.com/quick_start/pricing
 * - https://platform.moonshot.cn/docs/pricing/chat
 * - https://platform.minimaxi.com/docs/guides/text-generation
 * - https://platform.minimaxi.com/docs/api-reference/text-anthropic-api
 * - https://docs.bigmodel.cn/cn/guide/start/model-overview
 * - https://help.aliyun.com/zh/model-studio/models (Qwen/DashScope)
 * - https://siliconflow.cn/models
 * - https://siliconflow.cn/pricing
 * - https://www.volcengine.com/docs/82379/1330310
 * - https://platform.xiaomimimo.com/static/docs/pricing.md
 * - https://platform.xiaomimimo.com/static/docs/tokenplan/quick-access.md
 * - https://mimo.mi.com/static/docs/quick-start/summary/model.md
 * - https://mimo.mi.com/static/docs/api/chat/openai-api.md
 */

import { OLIVE_API_BASE_URL } from '@/lib/config/olive';
import { createOpenAI } from '@ai-sdk/openai';
import { createAzure } from '@ai-sdk/azure';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { defaultSettingsMiddleware, wrapLanguageModel, extractReasoningMiddleware } from 'ai';
import {
  createReasoningPreservationMiddleware,
  restoreReasoningContentInRequestBody,
  stripReasoningContentInRequestBody,
  wrapJsonResponseWithReasoning,
  wrapResponseWithReasoning,
} from './reasoning-sse';
import type { LanguageModel } from 'ai';
import type {
  ProviderId,
  ProviderConfig,
  ModelInfo,
  ModelConfig,
  ThinkingConfig,
} from '@/lib/types/provider';
import { applyModelMetadata, getCatalogThinkingCapability } from './model-metadata';
import { findModelById, getCatalogAliasModelId, stripDatedModelSuffix } from './model-aliases';
import { CHATGPT_USAGE_SETTINGS_URL } from '@/lib/chatgpt-plan/shared';
import {
  getDefaultThinkingConfig,
  getThinkingMode,
  pickThinkingBudget,
  pickThinkingEffort,
} from './thinking-config';
import { createLogger } from '@/lib/logger';
import { withAppAttributionInit } from '@/lib/config/app-attribution';
import { normalizeAzureBaseUrl } from './azure';
// NOTE: Do NOT import thinking-context.ts here — it uses node:async_hooks
// which is server-only, and this file is also used on the client via
// settings.ts. The thinking context is read from globalThis instead
// (set by thinking-context.ts at module load time on the server).

const log = createLogger('AIProviders');

// Re-export types for backward compatibility
export type { ProviderId, ProviderConfig, ModelInfo, ModelConfig };

/** Provider IDs whose logos are monochrome-dark and need `dark:invert` in dark mode */
export const MONO_LOGO_PROVIDERS: ReadonlySet<string> = new Set([
  'openai',
  'openrouter',
  'ollama',
  'chatgpt-plan',
]);

const XIAOMI_MIMO_CONTEXT_WINDOW = 1048576;
const XIAOMI_MIMO_OUTPUT_WINDOW = 131072;
const OLLAMA_DEFAULT_CONTEXT_WINDOW = 131072;

function createXiaomiThinkingModel(id: string, name: string, vision: boolean): ModelInfo {
  return {
    id,
    name,
    contextWindow: XIAOMI_MIMO_CONTEXT_WINDOW,
    outputWindow: XIAOMI_MIMO_OUTPUT_WINDOW,
    capabilities: {
      streaming: true,
      tools: true,
      vision,
      thinking: {
        toggleable: true,
        budgetAdjustable: false,
        defaultEnabled: true,
      },
    },
  };
}

function buildXiaomiCatalogModels(): ModelInfo[] {
  return [
    createXiaomiThinkingModel('mimo-v2.6-pro', 'MiMo V2.6 Pro', true),
    createXiaomiThinkingModel('mimo-v2.6-flash', 'MiMo V2.6 Flash', true),
    createXiaomiThinkingModel('mimo-v2.5-pro', 'MiMo V2.5 Pro', false),
    createXiaomiThinkingModel('mimo-v2.5', 'MiMo V2.5', true),
  ];
}

function buildOllamaCatalogModels(): ModelInfo[] {
  return [
    {
      id: 'llama3.3',
      name: 'Llama 3.3 70B',
      contextWindow: OLLAMA_DEFAULT_CONTEXT_WINDOW,
      outputWindow: 4096,
      capabilities: { streaming: true, tools: true, vision: false },
    },
    {
      id: 'gemma3',
      name: 'Gemma 3 12B',
      contextWindow: OLLAMA_DEFAULT_CONTEXT_WINDOW,
      outputWindow: 8192,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    {
      id: 'deepseek-r1',
      name: 'DeepSeek R1',
      contextWindow: OLLAMA_DEFAULT_CONTEXT_WINDOW,
      outputWindow: 8192,
      capabilities: { streaming: true, tools: false, vision: false },
    },
  ];
}

/**
 * Provider registry
 */
export const PROVIDERS: Record<ProviderId, ProviderConfig> = {
  openai: {
    id: 'openai',
    name: 'OpenAI',
    type: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    icon: '/logos/openai.svg',
    models: [
      {
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gpt-6.3-astra',
        name: 'GPT-6.3 Astra',
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gpt-6.1-terra',
        name: 'GPT-6.1 Terra',
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gpt-6-luna',
        name: 'GPT-6 Luna',
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gpt-5.6',
        name: 'GPT-5.6 Sol',
        legacy: true,
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gpt-5.6-terra',
        name: 'GPT-5.6 Terra',
        legacy: true,
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gpt-5.6-luna',
        name: 'GPT-5.6 Luna',
        legacy: true,
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        legacy: true,
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gpt-5.4-pro',
        name: 'GPT-5.4 Pro',
        legacy: true,
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        legacy: true,
        contextWindow: 1050000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'gpt-5.4-mini',
        name: 'GPT-5.4 Mini',
        legacy: true,
        contextWindow: 400000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'gpt-5.4-nano',
        name: 'GPT-5.4 Nano',
        legacy: true,
        contextWindow: 400000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
    ],
  },

  // ChatGPT plan usage (preview): the server signs in with ChatGPT and sends
  // Responses API requests on the user's plan. Its models come from the
  // signed-in account (lib/server/chatgpt-plan), so the catalogue lists none.
  'chatgpt-plan': {
    id: 'chatgpt-plan',
    name: 'ChatGPT plan',
    type: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: false,
    serverAdapter: { usageUrl: CHATGPT_USAGE_SETTINGS_URL },
    replaysReasoning: true,
    icon: '/logos/openai.svg',
    models: [],
  },

  azure: {
    id: 'azure',
    name: 'Azure OpenAI',
    type: 'azure',
    baseUrlPlaceholder: 'https://YOUR-RESOURCE.openai.azure.com/openai',
    supportsModelDiscovery: false,
    requiresApiKey: true,
    icon: '/logos/azure.svg',
    // Azure requests use user-defined deployment names rather than model IDs.
    models: [],
  },

  atlascloud: {
    id: 'atlascloud',
    name: 'Atlas Cloud',
    type: 'openai',
    defaultBaseUrl: 'https://api.atlascloud.ai/v1',
    supportsModelDiscovery: true,
    requiresApiKey: true,
    models: [
      {
        id: 'qwen/qwen3.5-flash',
        name: 'Qwen3.5 Flash',
        contextWindow: 1000000,
        outputWindow: 67072,
        capabilities: { streaming: true, tools: false, vision: false },
      },
      {
        id: 'deepseek-ai/deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        contextWindow: 1048576,
        outputWindow: 393216,
        // Live-verified with enabled/disabled thinking payloads and a forced
        // OpenAI-compatible function call against Atlas Cloud.
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
    ],
  },

  anthropic: {
    id: 'anthropic',
    name: 'Claude',
    type: 'anthropic',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    icon: '/logos/claude.svg',
    models: [
      {
        id: 'claude-opus-5-6',
        name: 'Claude Opus 5.6',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'claude-sonnet-5-6',
        name: 'Claude Sonnet 5.6',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'claude-opus-5',
        name: 'Claude Opus 5',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'claude-fable-5',
        name: 'Claude Fable 5',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'claude-opus-4-8',
        name: 'Claude Opus 4.8',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'claude-opus-4-7',
        name: 'Claude Opus 4.7',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'claude-opus-4-6',
        name: 'Claude Opus 4.6',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'claude-haiku-4-5',
        name: 'Claude Haiku 4.5',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
    ],
  },

  bedrock: {
    id: 'bedrock',
    name: 'Amazon Bedrock',
    type: 'bedrock',
    requiresApiKey: false,
    icon: '/logos/bedrock.svg',
    models: [
      {
        id: 'us.anthropic.claude-sonnet-5',
        name: 'Claude Sonnet 5 (Bedrock)',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'us.anthropic.claude-opus-4-8',
        name: 'Claude Opus 4.8 (Bedrock)',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'us.anthropic.claude-opus-4-7',
        name: 'Claude Opus 4.7 (Bedrock)',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'us.anthropic.claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6 (Bedrock)',
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'us.amazon.nova-pro-v1:0',
        name: 'Amazon Nova Pro',
        contextWindow: 300000,
        outputWindow: 10000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'us.amazon.nova-lite-v1:0',
        name: 'Amazon Nova Lite',
        contextWindow: 300000,
        outputWindow: 10000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'us.amazon.nova-micro-v1:0',
        name: 'Amazon Nova Micro',
        contextWindow: 128000,
        outputWindow: 10000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'us.meta.llama3-3-70b-instruct-v1:0',
        name: 'Llama 3.3 70B Instruct (Bedrock)',
        contextWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
    ],
  },

  google: {
    id: 'google',
    name: 'Gemini',
    type: 'google',
    requiresApiKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    icon: '/logos/gemini.svg',
    models: [
      {
        id: 'gemini-helium',
        name: 'Gemini Helium',
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'gemini-3.8-flash',
        name: 'Gemini 3.8 Flash',
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-3.7-flash',
        name: 'Gemini 3.7 Flash',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-3.6-flash',
        name: 'Gemini 3.6 Flash',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-3.5-flash-lite',
        name: 'Gemini 3.5 Flash-Lite',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-3.5-flash',
        name: 'Gemini 3.5 Flash',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-3.1-pro-preview',
        name: 'Gemini 3.1 Pro Preview',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-3-flash-preview',
        name: 'Gemini 3 Flash Preview',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-2.5-flash',
        name: 'Gemini 2.5 Flash',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'gemini-2.5-flash-lite',
        name: 'Gemini 2.5 Flash Lite',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 65536,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
    ],
  },

  glm: {
    id: 'glm',
    name: 'GLM',
    type: 'openai',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    alternateBaseUrls: [
      { label: 'settings.baseUrlRegion.china', url: 'https://open.bigmodel.cn/api/paas/v4' },
      { label: 'settings.baseUrlRegion.international', url: 'https://api.z.ai/api/paas/v4' },
    ],
    requiresApiKey: true,
    icon: '/logos/glm.svg',
    models: [
      // GLM-5.4 uses the same always-on thinking controls as GLM-5.3.
      {
        id: 'glm-5.4',
        name: 'GLM-5.4',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      // GLM-5.3 Series - Flagship; thinking cannot be disabled, only scaled
      // via reasoning_effort low/high/max (the API rejects "disabled").
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      // GLM-5.3-Flash - Native multimodal (320B MoE, 18B active); thinking is
      // always on with the same low/high/max effort scale as GLM-5.3.
      {
        id: 'glm-5.3-flash',
        name: 'GLM-5.3-Flash',
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      // GLM-5.2 Series - Long-horizon coding model
      {
        id: 'glm-5.2',
        name: 'GLM-5.2',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 128000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      // GLM-5.1 Series
      {
        id: 'glm-5.1',
        name: 'GLM-5.1',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'glm-5v-turbo',
        name: 'GLM-5V-Turbo',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      // GLM-5 Series
      {
        id: 'glm-5',
        name: 'GLM-5',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      // GLM-4.7 Series
      {
        id: 'glm-4.7',
        name: 'GLM-4.7',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'glm-4.7-flashx',
        name: 'GLM-4.7-FlashX',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'glm-4.7-flash',
        name: 'GLM-4.7-Flash',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      // GLM-4.6 Series - Advanced coding & reasoning
      {
        id: 'glm-4.6',
        name: 'GLM-4.6',
        legacy: true,
        contextWindow: 200000,
        outputWindow: 128000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'glm-4.6v',
        name: 'GLM-4.6V',
        legacy: true,
        contextWindow: 128000,
        outputWindow: 32000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'glm-4.6v-flash',
        name: 'GLM-4.6V-Flash',
        legacy: true,
        contextWindow: 128000,
        outputWindow: 32000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
    ],
  },

  qwen: {
    id: 'qwen',
    name: 'Qwen',
    type: 'openai',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    requiresApiKey: true,
    icon: '/logos/qwen.svg',
    models: [
      {
        id: 'qwen4-max',
        name: 'Qwen4 Max',
        contextWindow: 1000000,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'qwen3.7-plus',
        name: 'Qwen3.7 Plus',
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'qwen3.8-flash',
        name: 'Qwen3.8 Flash',
        contextWindow: 1000000,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'qwen3.7-max',
        name: 'Qwen3.7 Max',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'qwen3.6-plus',
        name: 'Qwen3.6 Plus',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'qwen3.6-plus-2026-04-02',
        name: 'Qwen3.6 Plus (2026-04-02)',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'qwen3.6-flash',
        name: 'Qwen3.6 Flash',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'qwen3.6-flash-2026-04-16',
        name: 'Qwen3.6 Flash (2026-04-16)',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'qwen3.6-35b-a3b',
        name: 'Qwen3.6 35B A3B',
        legacy: true,
        contextWindow: 262144,
        outputWindow: 64000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'qwen3.5-flash',
        name: 'Qwen3.5 Flash',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 65536,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'qwen3.5-plus',
        name: 'Qwen3.5 Plus',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 65536,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'qwen3-vl-plus',
        name: 'Qwen3 VL Plus',
        legacy: true,
        contextWindow: 262144,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
    ],
  },

  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    type: 'openai',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
    icon: '/logos/deepseek.svg',
    models: [
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        contextWindow: 1048576,
        outputWindow: 393216,
        capabilities: {
          streaming: true,
          tools: true,
          vision: false,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        contextWindow: 1048576,
        outputWindow: 393216,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
    ],
  },

  kimi: {
    id: 'kimi',
    name: 'Kimi',
    type: 'openai',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    alternateBaseUrls: [
      { label: 'settings.baseUrlRegion.china', url: 'https://api.moonshot.cn/v1' },
      { label: 'settings.baseUrlRegion.international', url: 'https://api.moonshot.ai/v1' },
    ],
    requiresApiKey: true,
    icon: '/logos/kimi.png',
    models: [
      {
        id: 'kimi-k3.1-pro',
        name: 'Kimi K3.1 Pro',
        contextWindow: 1048576,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'kimi-k3.1-pro-highspeed',
        name: 'Kimi K3.1 Pro HighSpeed',
        contextWindow: 1048576,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'kimi-k3.2-flash',
        name: 'Kimi K3.2 Flash',
        contextWindow: 1048576,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'kimi-k3',
        name: 'Kimi K3',
        legacy: true,
        contextWindow: 1048576,
        outputWindow: 131072,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'kimi-k2.7-code',
        name: 'Kimi K2.7 Code',
        legacy: true,
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'kimi-k2.7-code-highspeed',
        name: 'Kimi K2.7 Code HighSpeed',
        legacy: true,
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'kimi-k2.6',
        name: 'Kimi K2.6',
        legacy: true,
        contextWindow: 256000,
        outputWindow: 8192,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
    ],
  },

  minimax: {
    id: 'minimax',
    name: 'MiniMax',
    type: 'anthropic',
    defaultBaseUrl: 'https://api.minimaxi.com/anthropic/v1',
    alternateBaseUrls: [
      { label: 'settings.baseUrlRegion.china', url: 'https://api.minimaxi.com/anthropic/v1' },
      { label: 'settings.baseUrlRegion.international', url: 'https://api.minimax.io/anthropic/v1' },
    ],
    requiresApiKey: true,
    icon: '/logos/minimax.svg',
    models: [
      {
        id: 'MiniMax-M4',
        name: 'MiniMax M4',
        contextWindow: 1000000,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'MiniMax-M3.1-Flash',
        name: 'MiniMax M3.1 Flash',
        contextWindow: 1000000,
        outputWindow: 524288,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'DeepSeek-Flash',
        name: 'DeepSeek Flash',
        contextWindow: 1000000,
        outputWindow: 393216,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'MiniMax-M3',
        name: 'MiniMax M3',
        legacy: true,
        contextWindow: 1000000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'MiniMax-M2.7',
        name: 'MiniMax M2.7',
        legacy: true,
        contextWindow: 204800,
        outputWindow: 8192,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      // Text-generation table: context 204,800. M3 is the multimodal model;
      // these are language-only, with the same tool calling as M2.7.
      // Highspeed "效果不变", so M2.7-highspeed keeps M2.7's 8192 output.
      // M2's documented max output is 128k (including chain of thought).
      // M2.5 and M2.1 do not publish a max output, so it is omitted.
      {
        id: 'MiniMax-M2.7-highspeed',
        name: 'MiniMax M2.7 Highspeed',
        legacy: true,
        contextWindow: 204800,
        outputWindow: 8192,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'MiniMax-M2.5',
        name: 'MiniMax M2.5',
        legacy: true,
        contextWindow: 204800,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'MiniMax-M2.5-highspeed',
        name: 'MiniMax M2.5 Highspeed',
        legacy: true,
        contextWindow: 204800,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'MiniMax-M2.1',
        name: 'MiniMax M2.1',
        legacy: true,
        contextWindow: 204800,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'MiniMax-M2.1-highspeed',
        name: 'MiniMax M2.1 Highspeed',
        legacy: true,
        contextWindow: 204800,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'MiniMax-M2',
        name: 'MiniMax M2',
        legacy: true,
        contextWindow: 204800,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: false },
      },
    ],
  },

  siliconflow: {
    id: 'siliconflow',
    name: '硅基流动',
    type: 'openai',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    requiresApiKey: true,
    icon: '/logos/siliconflow.svg',
    models: [
      // DeepSeek Series
      {
        id: 'deepseek-ai/DeepSeek-V3.2',
        name: 'DeepSeek-V3.2',
        contextWindow: 128000,
        outputWindow: 8192,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'deepseek-ai/DeepSeek-R1',
        name: 'DeepSeek-R1',
        contextWindow: 128000,
        outputWindow: 8192,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      // Qwen Series
      {
        id: 'Qwen/Qwen3-VL-32B-Instruct',
        name: 'Qwen3-VL-32B-Instruct',
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
    ],
  },

  doubao: {
    id: 'doubao',
    name: '豆包',
    type: 'openai',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    requiresApiKey: true,
    icon: '/logos/doubao.svg',
    models: [
      {
        id: 'doubao-seed-2-2-turbo-261215',
        name: 'Doubao Seed 2.2 Turbo',
        contextWindow: 1048576,
        outputWindow: 262144,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-1-pro-260915',
        name: 'Doubao Seed 2.1 Pro',
        contextWindow: 1048576,
        outputWindow: 262144,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-1-lite-260915',
        name: 'Doubao Seed 2.1 Lite',
        contextWindow: 1048576,
        outputWindow: 262144,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-evolving',
        name: 'Doubao Seed Evolving',
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-1-pro-260628',
        name: 'Doubao Seed 2.1 Pro',
        legacy: true,
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-1-turbo-260628',
        name: 'Doubao Seed 2.1 Turbo',
        legacy: true,
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-character-260628',
        name: 'Doubao Seed Character',
        legacy: true,
        contextWindow: 256000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-0-pro-260215',
        name: 'Doubao Seed 2.0 Pro',
        legacy: true,
        contextWindow: 128000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-0-lite-260215',
        name: 'Doubao Seed 2.0 Lite',
        legacy: true,
        contextWindow: 128000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'doubao-seed-2-0-mini-260215',
        name: 'Doubao Seed 2.0 Mini',
        legacy: true,
        contextWindow: 128000,
        outputWindow: 32768,
        capabilities: { streaming: true, tools: true, vision: true },
      },
    ],
  },

  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    type: 'openai',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    icon: '/logos/openrouter.svg',
    models: [
      {
        id: 'deepseek/deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        contextWindow: 1048576,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        contextWindow: 1048576,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: false },
      },
    ],
  },

  grok: {
    id: 'grok',
    name: 'Grok',
    type: 'openai',
    defaultBaseUrl: 'https://api.x.ai/v1',
    requiresApiKey: true,
    models: [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        contextWindow: 500000,
        outputWindow: 500000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'grok-4.5',
        name: 'Grok 4.5',
        contextWindow: 500000,
        outputWindow: 500000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: true,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'grok-4.3',
        name: 'Grok 4.3',
        contextWindow: 1000000,
        outputWindow: 30000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: true,
            budgetAdjustable: true,
            defaultEnabled: false,
          },
        },
      },
      {
        id: 'grok-build-0.1',
        name: 'Grok Build 0.1',
        contextWindow: 256000,
        outputWindow: 256000,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'grok-4.20-reasoning',
        name: 'Grok 4.20 Reasoning',
        contextWindow: 2000000,
        outputWindow: 131072,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
      {
        id: 'grok-4.20',
        name: 'Grok 4.20',
        contextWindow: 2000000,
        outputWindow: 131072,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'grok-4.20-multi-agent',
        name: 'Grok 4.20 Multi-Agent',
        contextWindow: 2000000,
        outputWindow: 131072,
        capabilities: {
          streaming: true,
          tools: true,
          vision: true,
          thinking: {
            toggleable: false,
            budgetAdjustable: false,
            defaultEnabled: true,
          },
        },
      },
    ],
  },

  'tencent-hunyuan': {
    id: 'tencent-hunyuan',
    name: 'Tencent Hunyuan',
    type: 'openai',
    defaultBaseUrl: 'https://tokenhub.tencentmaas.com/v1',
    alternateBaseUrls: [
      { label: 'settings.baseUrlRegion.china', url: 'https://tokenhub.tencentmaas.com/v1' },
      {
        label: 'settings.baseUrlRegion.international',
        url: 'https://tokenhub-intl.tencentmaas.com/v1',
      },
    ],
    requiresApiKey: true,
    icon: '/logos/hunyuan.svg',
    models: [
      {
        id: 'hy3',
        name: 'Tencent Hy3',
        contextWindow: 256000,
        outputWindow: 64000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
    ],
  },

  xiaomi: {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    type: 'openai',
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    alternateBaseUrls: [
      { label: 'settings.baseUrlRegion.xiaomiPayg', url: 'https://api.xiaomimimo.com/v1' },
      {
        label: 'settings.baseUrlRegion.xiaomiTokenPlanCN',
        url: 'https://token-plan-cn.xiaomimimo.com/v1',
      },
      {
        label: 'settings.baseUrlRegion.xiaomiTokenPlanSGP',
        url: 'https://token-plan-sgp.xiaomimimo.com/v1',
      },
      {
        label: 'settings.baseUrlRegion.xiaomiTokenPlanEU',
        url: 'https://token-plan-ams.xiaomimimo.com/v1',
      },
    ],
    requiresApiKey: true,
    icon: '/logos/xiaomi.svg',
    models: buildXiaomiCatalogModels(),
  },

  olive: {
    id: 'olive',
    name: 'Olive',
    type: 'openai',
    defaultBaseUrl: OLIVE_API_BASE_URL,
    requiresApiKey: true,
    replaysReasoning: true,
    icon: '/logos/olive.svg',
    models: [
      {
        id: 'olive-chat',
        name: 'Olive Chat',
        contextWindow: 1048576,
        outputWindow: 393216,
        capabilities: { streaming: true, tools: true, vision: true },
      },
    ],
  },

  tokendance: {
    id: 'tokendance',
    name: 'TokenDance',
    type: 'openai',
    defaultBaseUrl: 'https://tokendance.space/gateway/v1',
    requiresApiKey: true,
    icon: '/logos/tokendance.svg',
    models: [
      // The plan's own family. Context, output and vision are not published,
      // so this row only gives the id a catalog entry. Thinking is attached
      // from model-metadata.
      { id: 'cogevol-base', name: 'Cogevol Base' },
      { id: 'cogevol-slide-0828', name: 'Cogevol Slide' },
      { id: 'cogevol-interactive-0828', name: 'Cogevol Interactive' },
      {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        contextWindow: 1000000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        contextWindow: 1048576,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 1000000,
        capabilities: { streaming: true, tools: true, vision: false },
      },
      {
        id: 'kimi-k3',
        name: 'Kimi K3',
        contextWindow: 1048576,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'qwen3.8-max',
        name: 'Qwen3.8 Max',
        contextWindow: 1000000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'seed-2.1-pro',
        name: 'Seed 2.1 Pro',
        contextWindow: 256000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
      {
        id: 'minimax-m3',
        name: 'MiniMax M3',
        contextWindow: 1000000,
        capabilities: { streaming: true, tools: true, vision: true },
      },
    ],
  },

  ollama: {
    id: 'ollama',
    name: 'Ollama',
    type: 'openai',
    defaultBaseUrl: 'http://localhost:11434/v1',
    requiresApiKey: false,
    icon: '/logos/ollama.svg',
    models: buildOllamaCatalogModels(),
  },

  lemonade: {
    id: 'lemonade',
    name: 'Lemonade',
    type: 'openai',
    defaultBaseUrl: 'http://localhost:13305/v1',
    requiresApiKey: false,
    icon: '/logos/lemonade.svg',
    models: [
      {
        id: 'Gemma-4-26B-A4B-it-GGUF',
        name: 'Gemma 4 26B A4B IT GGUF',
        capabilities: { streaming: true, tools: true, vision: false },
      },
    ],
  },
};

applyModelMetadata(PROVIDERS);

/**
 * Get provider config (from built-in or unified config in localStorage)
 */
function getProviderConfig(providerId: ProviderId): ProviderConfig | null {
  // Check built-in providers first
  if (PROVIDERS[providerId]) {
    return PROVIDERS[providerId];
  }

  // Check unified providersConfig in localStorage (browser only)
  if (typeof window !== 'undefined') {
    try {
      const storedConfig = localStorage.getItem('providersConfig');
      if (storedConfig) {
        const config = JSON.parse(storedConfig);
        const providerSettings = config[providerId];
        if (providerSettings) {
          return {
            id: providerId,
            name: providerSettings.name,
            type: providerSettings.type,
            defaultBaseUrl: providerSettings.defaultBaseUrl,
            icon: providerSettings.icon,
            requiresApiKey: providerSettings.requiresApiKey,
            models: providerSettings.models,
          };
        }
      }
    } catch (e) {
      log.error('Failed to load provider config:', e);
    }
  }

  return null;
}

/**
 * Model instance with its configuration info
 */
export interface ModelWithInfo {
  model: LanguageModel;
  modelInfo: ModelInfo | null;
}

/**
 * Whether the transport must keep a response's reasoning and send it back on
 * the next turn. Covers every model on DeepSeek's request adapter (deepseek and
 * the atlascloud deepseek models) plus the Kimi K3 series, which each reject a multi-turn
 * request whose assistant messages drop the field. One predicate for both the
 * request-side gates below and the agent driver's includeReasoning gate, so the
 * two cannot drift apart again.
 */
export function preservesReasoning(providerId: string, modelId: string, baseUrl?: string): boolean {
  if (PROVIDERS[providerId as ProviderId]?.replaysReasoning) return true;
  if (providerId === 'kimi' && /^kimi-k3(?:[.-]|$)/.test(modelId)) return true;
  // Kimi K3 aliases on the Coding endpoint reject a follow-up turn that drops
  // reasoning_content, including after a tool call (#2749).
  if (
    (providerId === 'kimi' || providerId === 'openai') &&
    ['k3', 'k3-256k', 'k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed'].includes(modelId)
  )
    return baseUrl === undefined || isKimiCodingBaseUrl(baseUrl);
  return getCatalogThinkingCapability(providerId, modelId)?.requestAdapter === 'deepseek';
}

/** {@link preservesReasoning} for the AI SDK model instance the driver holds. */
export function preservesReasoningForModel(model: LanguageModel | string): boolean {
  if (typeof model === 'string') return false;
  const provider = (model as { provider?: string }).provider;
  const modelId = (model as { modelId?: string }).modelId;
  if (!provider || !modelId) return false;
  const separator = provider.indexOf('.');
  const providerId = separator > 0 ? provider.slice(0, separator) : provider;
  return providerId in PROVIDERS && preservesReasoning(providerId, modelId);
}

/**
 * Whether an error body is DeepSeek's thinking-mode rejection of an assistant
 * turn without reasoning_content ("The `reasoning_content` in the thinking
 * mode must be passed back to the API."). Matches the error message, not the
 * whole body, so an unrelated 400 that merely echoes the request cannot match.
 */
function isReasoningContentPassBackError(errorText: string): boolean {
  let message = errorText;
  try {
    const parsed = JSON.parse(errorText) as { error?: { message?: unknown }; message?: unknown };
    const candidate = parsed?.error?.message ?? parsed?.message;
    if (typeof candidate === 'string') message = candidate;
  } catch {
    /* not JSON: match the raw text */
  }
  return /reasoning_content/i.test(message) && /passed\s+back/i.test(message);
}

/**
 * Add an empty reasoning_content to every assistant tool-call message that
 * lacks one. Returns undefined when nothing changed (a retry could not help).
 */
function withEmptyToolCallReasoning(requestBody: string): string | undefined {
  try {
    const body = JSON.parse(requestBody);
    let changed = false;
    for (const message of body?.messages ?? []) {
      if (
        message?.role === 'assistant' &&
        message.reasoning_content === undefined &&
        Array.isArray(message.tool_calls) &&
        message.tool_calls.length > 0
      ) {
        message.reasoning_content = '';
        changed = true;
      }
    }
    return changed ? JSON.stringify(body) : undefined;
  } catch {
    return undefined;
  }
}

/** Warn once per model and mode, not on every request. */
const uncataloguedThinkingWarned = new Set<string>();

/**
 * Thinking params for a model with no catalog thinking capability (a custom
 * provider or an unlisted model behind an OpenAI-compatible server).
 *
 * Self-hosted servers such as vLLM and sglang render Qwen3-style chat
 * templates with thinking on by default, so the reasoning lands in the content
 * field unless the request toggles it off. When the thinking mode is stated
 * explicitly, send the generic `chat_template_kwargs` switch those servers
 * understand. With no explicit mode nothing is sent, so unconfigured requests
 * are unchanged.
 */
function getUncataloguedThinkingBodyParams(
  providerId: ProviderId,
  modelId: string,
  config: ThinkingConfig,
  mode: ReturnType<typeof getThinkingMode>,
): { params: Record<string, unknown>; disablesThinking: boolean } | undefined {
  // Deployments behind OpenAI-compatible gateways whose upstream rejects the
  // generic vLLM-style switch (it answers 502 for chat_template_kwargs) can opt
  // out of sending it to uncatalogued models entirely.
  if (process.env.OPENMAIC_UNCATALOGUED_THINKING_BODY_PARAMS === 'off') return undefined;

  if (mode !== 'enabled' && mode !== 'disabled') return undefined;

  const thinkingEnabled = mode === 'enabled';
  const chatTemplateKwargs: Record<string, unknown> = { enable_thinking: thinkingEnabled };
  if (
    thinkingEnabled &&
    typeof config.budgetTokens === 'number' &&
    Number.isFinite(config.budgetTokens) &&
    config.budgetTokens > 0
  ) {
    chatTemplateKwargs.thinking_budget = Math.round(config.budgetTokens);
  }
  const warnKey = `${providerId}:${modelId}:${mode}`;
  if (!uncataloguedThinkingWarned.has(warnKey)) {
    uncataloguedThinkingWarned.add(warnKey);
    log.warn(
      `Model ${providerId}:${modelId} has no catalog thinking capability; ` +
        `applying generic chat_template_kwargs.enable_thinking=${thinkingEnabled}`,
    );
  }
  return {
    params: { chat_template_kwargs: chatTemplateKwargs },
    disablesThinking: !thinkingEnabled,
  };
}

function getCompatThinkingBodyParams(
  providerId: ProviderId,
  modelId: string,
  config: ThinkingConfig,
  options: { hasTools?: boolean } = {},
): { params: Record<string, unknown>; disablesThinking: boolean } | undefined {
  // This model is served through an OpenAI-compatible gateway even when the
  // deployment uses the `openai` provider slot. The gateway's chat template
  // toggle is neither OpenAI's `reasoning_effort` nor DeepSeek's native
  // `thinking` object: it requires this exact vLLM template argument.
  const mode = getThinkingMode(config);
  if (providerId === 'openai' && modelId === 'deepseek-v4-flash-vision-exp') {
    if (mode === undefined) return undefined;
    const gatewayThinkingEnabled = mode === 'enabled';
    return {
      params: { chat_template_kwargs: { thinking: gatewayThinkingEnabled } },
      disablesThinking: !gatewayThinkingEnabled,
    };
  }

  // Explicit modes also apply to provider aliases absent from the local catalogue.
  if (providerId === 'deepseek') {
    if (mode === 'disabled' || config.effort === 'none')
      return { params: { thinking: { type: 'disabled' } }, disablesThinking: true };
    if (config.effort === 'low')
      return {
        params: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
        disablesThinking: false,
      };
  }
  const capability = getCatalogThinkingCapability(providerId, modelId);
  if (!capability) return getUncataloguedThinkingBodyParams(providerId, modelId, config, mode);
  if (capability.control === 'none') return undefined;

  const budget = pickThinkingBudget(capability, config);

  switch (capability.requestAdapter) {
    case 'openai': {
      const effort = pickThinkingEffort(capability, config);
      // An effort value never disables thinking on this transport.
      return effort ? { params: { reasoning_effort: effort }, disablesThinking: false } : undefined;
    }

    case 'kimi':
    case 'xiaomi':
      if (mode === 'disabled')
        return { params: { thinking: { type: 'disabled' } }, disablesThinking: true };
      if (mode === 'enabled')
        return { params: { thinking: { type: 'enabled' } }, disablesThinking: false };
      return undefined;

    case 'glm': {
      if (capability.control === 'effort') {
        if (mode === 'disabled' || config.effort === 'none') {
          // Forced-thinking models (GLM-5.3/5.3-Flash) reject
          // {type:'disabled'} ("该模型始终思考,不支持关闭思考"); use the
          // lightest effort instead of failing the whole request.
          if (capability.toggleable === false) {
            const lightest = capability.effortValues?.[0];
            return lightest
              ? {
                  params: { thinking: { type: 'enabled' }, reasoning_effort: lightest },
                  disablesThinking: false,
                }
              : undefined;
          }
          return { params: { thinking: { type: 'disabled' } }, disablesThinking: true };
        }

        const effort =
          config.effort && capability.effortValues?.includes(config.effort)
            ? config.effort
            : mode === 'enabled'
              ? capability.defaultEffort
              : undefined;
        const body: Record<string, unknown> = {};
        if (mode === 'enabled' || effort) body.thinking = { type: 'enabled' };
        if (effort) body.reasoning_effort = effort;
        return Object.keys(body).length > 0 ? { params: body, disablesThinking: false } : undefined;
      }
      if (mode === 'disabled')
        return { params: { thinking: { type: 'disabled' } }, disablesThinking: true };
      if (mode === 'enabled')
        return { params: { thinking: { type: 'enabled' } }, disablesThinking: false };
      return undefined;
    }

    case 'deepseek': {
      if (mode === 'disabled' || config.effort === 'none') {
        return { params: { thinking: { type: 'disabled' } }, disablesThinking: true };
      }
      // Current DeepSeek endpoints accept explicit low effort with tools.
      // Preserve the existing toggle-only path for other tool requests.
      if (options.hasTools && config.effort !== 'low') {
        return { params: { thinking: { type: 'enabled' } }, disablesThinking: false };
      }
      const effort =
        config.effort === 'low'
          ? 'low'
          : config.effort === 'max' || config.effort === 'xhigh'
            ? 'max'
            : 'high';
      return {
        params: {
          thinking: { type: 'enabled' },
          reasoning_effort: effort,
        },
        disablesThinking: false,
      };
    }

    case 'qwen': {
      if (mode === 'disabled')
        return { params: { enable_thinking: false }, disablesThinking: true };
      const body: Record<string, unknown> = {};
      if (mode === 'enabled') body.enable_thinking = true;
      if (budget !== undefined) body.thinking_budget = budget;
      return Object.keys(body).length > 0 ? { params: body, disablesThinking: false } : undefined;
    }

    case 'siliconflow': {
      const body: Record<string, unknown> = {};
      let disablesThinking = false;
      if (capability.control === 'toggle-budget') {
        if (mode === 'disabled') {
          body.enable_thinking = false;
          disablesThinking = true;
        }
        if (mode === 'enabled') body.enable_thinking = true;
      }
      if (budget !== undefined && budget > 0) body.thinking_budget = budget;
      return Object.keys(body).length > 0 ? { params: body, disablesThinking } : undefined;
    }

    case 'doubao': {
      if (capability.control === 'effort') {
        const effort =
          mode === 'disabled'
            ? 'minimal'
            : config.effort && capability.effortValues?.includes(config.effort)
              ? config.effort
              : mode === 'enabled'
                ? capability.defaultEffort
                : undefined;
        // 'minimal' is the floor below 'disabled': the model still reasons.
        return effort
          ? { params: { reasoning_effort: effort }, disablesThinking: false }
          : undefined;
      }
      if (mode === 'auto')
        return { params: { thinking: { type: 'auto' } }, disablesThinking: false };
      if (mode === 'disabled')
        return { params: { thinking: { type: 'disabled' } }, disablesThinking: true };
      if (mode === 'enabled')
        return { params: { thinking: { type: 'enabled' } }, disablesThinking: false };
      return undefined;
    }

    case 'openrouter': {
      const reasoning: Record<string, unknown> = {};
      if (mode === 'disabled') reasoning.enabled = false;
      if (mode === 'enabled') reasoning.enabled = true;
      if (config.effort) reasoning.effort = config.effort;
      if (budget !== undefined) reasoning.max_tokens = budget;
      if (typeof config.excludeReasoningOutput === 'boolean') {
        reasoning.exclude = config.excludeReasoningOutput;
      }
      return Object.keys(reasoning).length > 0
        ? { params: { reasoning }, disablesThinking: mode === 'disabled' }
        : undefined;
    }

    case 'hunyuan': {
      let reasoningEffort: 'no_think' | 'low' | 'high' | undefined;
      if (mode === 'disabled' || config.effort === 'none') {
        reasoningEffort = 'no_think';
      } else if (config.effort === 'high' || config.effort === 'max' || config.effort === 'xhigh') {
        reasoningEffort = 'high';
      } else if (
        config.effort === 'low' ||
        config.effort === 'medium' ||
        config.effort === 'minimal'
      ) {
        reasoningEffort = 'low';
      } else if (mode === 'enabled') {
        reasoningEffort = capability.defaultEffort === 'high' ? 'high' : 'low';
      }
      return reasoningEffort
        ? {
            params: { chat_template_kwargs: { reasoning_effort: reasoningEffort } },
            disablesThinking: reasoningEffort === 'no_think',
          }
        : undefined;
    }

    case 'lemonade': {
      const chatTemplateKwargs: Record<string, unknown> = {};
      const thinkingEnabled = mode === 'enabled';
      chatTemplateKwargs.enable_thinking = thinkingEnabled;
      if (thinkingEnabled && budget !== undefined) {
        chatTemplateKwargs.thinking_budget = budget;
      }
      return {
        params: { chat_template_kwargs: chatTemplateKwargs },
        disablesThinking: !thinkingEnabled,
      };
    }

    default:
      return undefined;
  }
}

function normalizeMiniMaxAnthropicBaseUrl(
  providerId: ProviderId,
  baseUrl?: string,
): string | undefined {
  if (providerId !== 'minimax' || !baseUrl) {
    return baseUrl;
  }

  const trimmed = baseUrl.replace(/\/$/, '');
  if (trimmed.endsWith('/anthropic/v1')) {
    return trimmed;
  }
  if (trimmed.endsWith('/anthropic')) {
    return `${trimmed}/v1`;
  }
  return `${trimmed}/anthropic/v1`;
}

function resolveBedrockRegion(): string {
  return (
    process.env.BEDROCK_REGION?.trim() ||
    process.env.AWS_REGION?.trim() ||
    process.env.AWS_DEFAULT_REGION?.trim() ||
    'us-east-1'
  );
}

interface BedrockCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

type BedrockCredentialProvider = () => Promise<BedrockCredentials>;

let bedrockCredentialProviderPromise: Promise<BedrockCredentialProvider> | undefined;

function getBedrockCredentialProvider(): Promise<BedrockCredentialProvider> {
  bedrockCredentialProviderPromise ??= import('@aws-sdk/credential-providers').then(
    ({ fromNodeProviderChain }) => fromNodeProviderChain(),
  );
  return bedrockCredentialProviderPromise;
}

function createBedrockCredentialProvider(): BedrockCredentialProvider {
  return async () => {
    const credentialProvider = await getBedrockCredentialProvider();
    const credentials = await credentialProvider();
    return {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
      expiration: credentials.expiration,
    };
  };
}

/** GPT-6 calls tools through the Responses API only. */
function isGpt6(modelId: string): boolean {
  return /^gpt-6(?:[.-]|$)/.test(modelId);
}

function shouldUseOpenAIResponsesApi(providerId: ProviderId, modelId: string): boolean {
  if (providerId !== 'openai') return false;

  return (
    isGpt6(modelId) ||
    /^gpt-5\.\d+-pro(?:-|$)/.test(modelId) ||
    /^gpt-5\.6(?:-|$)/.test(modelId) ||
    /^gpt-5\.5(?:-|$)/.test(modelId) ||
    /^gpt-5\.[3-9]-codex(?:-|$)/.test(modelId)
  );
}

/**
 * A base URL reduced to the endpoint it addresses: origin plus path, with
 * trailing slashes dropped and any query string discarded. `undefined` when it
 * does not parse as a URL.
 */
function endpointKey(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl.trim());
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
}

function usesCustomOpenAIBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;

  const key = endpointKey(trimmed);
  // An unparseable URL counts as custom: the operator pointed this provider
  // somewhere, and that somewhere is not the OpenAI service.
  return key === undefined || key !== 'https://api.openai.com/v1';
}

function isKimiCodingBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl.trim());
    const isKimiHost = url.hostname === 'api.kimi.com' || url.hostname === 'api.kimi.ai';
    return isKimiHost && /^\/coding(?:\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Whether `baseUrl` addresses a provider's own service rather than a relay.
 *
 * `usesCustomOpenAIBaseUrl` recognises OpenAI's origin alone, so every other
 * provider's native endpoint reads as "custom" to it. The distinction decides
 * whether the compat streaming path applies, and that path exists for RELAYS: a
 * relay is what carries an idle timeout to defeat, and a provider's own
 * endpoint is not.
 */
function isProviderNativeBaseUrl(providerId: ProviderId, baseUrl?: string): boolean {
  if (!baseUrl) return false;
  const nativeBaseUrl = PROVIDERS[providerId]?.defaultBaseUrl;
  if (!nativeBaseUrl) return false;
  const key = endpointKey(baseUrl);
  return key !== undefined && key === endpointKey(nativeBaseUrl);
}

function shouldUseOpenAIStreamingChatCompat(providerId: ProviderId, baseUrl?: string): boolean {
  return (
    // Grok behind a relay is the same shape as OpenAI behind one. A long
    // non-streaming generation sends nothing until the model has the whole
    // answer, so the relay's idle timeout cuts the connection (~5 min 504).
    // Streaming upstream keeps bytes flowing; the SSE is buffered back into a
    // normal JSON response for the caller.
    (providerId === 'openai' || providerId === 'grok') &&
    // ...but only for a relay. Grok's own api.x.ai is not one, and it reads as
    // custom to `usesCustomOpenAIBaseUrl`, which knows OpenAI's origin alone.
    !isProviderNativeBaseUrl(providerId, baseUrl) &&
    usesCustomOpenAIBaseUrl(baseUrl) &&
    process.env.OPENAI_COMPAT_USE_STREAMING_CHAT === 'true'
  );
}

function requestUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function appendChatDelta(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const record = part as Record<string, unknown>;
      return typeof record.text === 'string' ? record.text : '';
    })
    .join('');
}

function openAIJsonResponseHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('transfer-encoding');
  return headers;
}

function openAIStreamErrorStatus(error: Record<string, unknown>): number {
  const status =
    typeof error.code === 'number'
      ? error.code
      : typeof error.code === 'string'
        ? Number(error.code)
        : NaN;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

/**
 * Non-streaming LLM completions only receive response headers once the whole
 * completion exists, and thinking models routinely think for more than five
 * minutes on a large prompt (observed: glm-5.2 at reasoning_effort=max on
 * scene generation). undici's default 300 s headers timeout turns that into
 * `Cannot connect to API: Headers Timeout Error` at exactly 300 s, before the
 * model ever answers. LLM-bound fetches attach this dispatcher instead, with
 * a budget that covers the slowest thinking model.
 */
export const LLM_FETCH_TIMEOUT_MS = 15 * 60 * 1000;

/** V3 conversations opt out per call; other model requests keep their policy. */
export function llmFetchTimeoutMs(): number {
  const context = (
    globalThis as typeof globalThis & {
      __llmExecutionContext?: { getStore(): { unbounded: boolean } | undefined };
    }
  ).__llmExecutionContext;
  return context?.getStore()?.unbounded ? 0 : LLM_FETCH_TIMEOUT_MS;
}
let unboundedDispatcherPromise: Promise<unknown> | undefined;
let llmDispatcherPromise: Promise<unknown> | undefined;
let warnedLlmDispatcherFailure = false;

function getLlmDispatcher(): Promise<unknown> {
  if (llmFetchTimeoutMs() === 0) {
    unboundedDispatcherPromise ??= import(/* webpackIgnore: true */ 'undici')
      .then(({ Agent }) => new Agent({ headersTimeout: 0, bodyTimeout: 0 }))
      .catch((error: unknown) => {
        unboundedDispatcherPromise = undefined;
        throw error;
      });
    return unboundedDispatcherPromise;
  }
  // `??=` caches whatever promise this produces — including a rejected one.
  // Drop the cache on failure so a single transient undici import (or Agent
  // construction) error can't brick every transportFetch call for the life
  // of the worker; the next call retries instead of reusing the rejection.
  llmDispatcherPromise ??= import(/* webpackIgnore: true */ 'undici')
    .then(
      ({ Agent }) =>
        new Agent({
          headersTimeout: LLM_FETCH_TIMEOUT_MS,
          bodyTimeout: LLM_FETCH_TIMEOUT_MS,
        }),
    )
    .catch((error: unknown) => {
      llmDispatcherPromise = undefined;
      throw error;
    });
  return llmDispatcherPromise;
}

async function fetchCustomOpenAIChat(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl: typeof fetch = (fetchInput, fetchInit) => globalThis.fetch(fetchInput, fetchInit),
): Promise<Response> {
  const requestUrl = requestUrlString(input);
  if (!requestUrl.includes('/chat/completions') || !init?.body || typeof init.body !== 'string') {
    return fetchImpl(input, init);
  }

  let requestBody: Record<string, unknown>;
  try {
    requestBody = JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return fetchImpl(input, init);
  }

  if (requestBody.stream === true) return fetchImpl(input, init);

  const streamOptions =
    requestBody.stream_options &&
    typeof requestBody.stream_options === 'object' &&
    !Array.isArray(requestBody.stream_options)
      ? (requestBody.stream_options as Record<string, unknown>)
      : {};

  const response = await fetchImpl(input, {
    ...init,
    body: JSON.stringify({
      ...requestBody,
      stream: true,
      stream_options: { ...streamOptions, include_usage: true },
    }),
  });
  if (!response.ok) return response;

  const rawStream = await response.text();
  const streamLines = rawStream.split(/\r?\n/);
  if (!streamLines.some((line) => line.startsWith('data:'))) {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.delete('transfer-encoding');
    return new Response(rawStream, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  let id = '';
  let created = 0;
  let model = typeof requestBody.model === 'string' ? requestBody.model : '';
  let content = '';
  let finishReason: unknown = null;
  let usage: unknown;
  const toolCalls = new Map<
    number,
    { id: string; type: string; function: { name: string; arguments: string } }
  >();

  for (const line of streamLines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;

    try {
      const chunk = JSON.parse(data) as Record<string, unknown>;
      const error =
        chunk.error && typeof chunk.error === 'object' && !Array.isArray(chunk.error)
          ? (chunk.error as Record<string, unknown>)
          : undefined;
      if (error && typeof error.message === 'string') {
        return new Response(JSON.stringify(chunk), {
          status: openAIStreamErrorStatus(error),
          headers: openAIJsonResponseHeaders(response),
        });
      }

      if (typeof chunk.id === 'string') id = chunk.id;
      if (typeof chunk.created === 'number') created = chunk.created;
      if (typeof chunk.model === 'string') model = chunk.model;
      if (chunk.usage) usage = chunk.usage;

      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const rawChoice of choices) {
        if (!rawChoice || typeof rawChoice !== 'object') continue;
        const choice = rawChoice as Record<string, unknown>;
        if (typeof choice.index === 'number' && choice.index !== 0) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        if (!choice.delta || typeof choice.delta !== 'object') continue;
        const delta = choice.delta as Record<string, unknown>;
        content += appendChatDelta(delta.content);

        if (!Array.isArray(delta.tool_calls)) continue;
        for (const rawToolCall of delta.tool_calls) {
          if (!rawToolCall || typeof rawToolCall !== 'object') continue;
          const toolCall = rawToolCall as Record<string, unknown>;
          const index = typeof toolCall.index === 'number' ? toolCall.index : 0;
          const current = toolCalls.get(index) || {
            id: '',
            type: 'function',
            function: { name: '', arguments: '' },
          };
          if (typeof toolCall.id === 'string') current.id = toolCall.id;
          if (typeof toolCall.type === 'string') current.type = toolCall.type;
          if (toolCall.function && typeof toolCall.function === 'object') {
            const fn = toolCall.function as Record<string, unknown>;
            if (typeof fn.name === 'string' && fn.name) current.function.name = fn.name;
            if (typeof fn.arguments === 'string') current.function.arguments += fn.arguments;
          }
          toolCalls.set(index, current);
        }
      }
    } catch {
      // Ignore non-JSON SSE lines and continue collecting valid chunks.
    }
  }

  const message: Record<string, unknown> = { role: 'assistant', content };
  if (toolCalls.size > 0) {
    message.tool_calls = [...toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, toolCall]) => toolCall);
  }

  return new Response(
    JSON.stringify({
      id: id || `chatcmpl_${Date.now()}`,
      object: 'chat.completion',
      created: created || Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    }),
    {
      status: response.status,
      statusText: response.statusText,
      headers: openAIJsonResponseHeaders(response),
    },
  );
}

/** A request's headers without an `Authorization` that carries no credential (`Bearer `). */
export function withoutEmptyBearer(init: RequestInit | undefined): RequestInit | undefined {
  if (!init?.headers) return init;
  const headers = new Headers(init.headers);
  let empty = false;
  headers.forEach((value, name) => {
    if (name === 'authorization' && /^bearer\s*$/i.test(value)) empty = true;
  });
  if (!empty) return init;
  headers.delete('authorization');
  return { ...init, headers };
}

/** Returns true if the provider requires an API key (defaults to true for unknown providers). */
export function isProviderKeyRequired(providerId: string): boolean {
  return getProviderConfig(providerId as ProviderId)?.requiresApiKey ?? true;
}

/**
 * Fallback max output tokens for Anthropic-protocol models when neither the
 * caller nor the built-in catalog provides one. Anthropic's Messages API
 * requires `max_tokens` on every request, and `@ai-sdk/anthropic` otherwise
 * defaults unknown model IDs to 4096.
 */
export const ANTHROPIC_UNKNOWN_MODEL_MAX_OUTPUT_TOKENS = 16_384;

function hasBuiltInAnthropicSdkOutputDefault(modelId: string): boolean {
  return (
    modelId.includes('claude-opus-4-') ||
    modelId.includes('claude-sonnet-4-') ||
    modelId.includes('claude-haiku-4-5') ||
    modelId.includes('claude-3-haiku')
  );
}

function usesCustomCatalogEndpoint(providerId: ProviderId, baseUrl?: string): boolean {
  if (providerId !== 'openai' && providerId !== 'anthropic') return false;
  if (!baseUrl?.trim()) return false;
  const key = endpointKey(baseUrl);
  if (key === undefined) return true;
  const provider = PROVIDERS[providerId];
  if (!provider) return true;
  const officialUrls = [
    provider.defaultBaseUrl,
    ...(provider.alternateBaseUrls?.map((entry) => entry.url) ?? []),
  ].filter((url): url is string => !!url);
  return !officialUrls.some((url) => endpointKey(url) === key);
}

/**
 * Get a configured language model instance with its info
 * Accepts individual parameters for flexibility and security
 */
export function getModel(config: ModelConfig): ModelWithInfo {
  // providerType can come from client for custom providers; fall back to registry.
  let providerType = config.providerType;
  const provider = getProviderConfig(config.providerId);
  const requiresApiKey = config.requiresApiKey ?? provider?.requiresApiKey ?? true;

  // Catalog metadata only. config.modelId is still the id sent on the wire.
  const modelInfo =
    getModelInfo(config.providerId, config.modelId) ??
    (usesCustomCatalogEndpoint(config.providerId, config.baseUrl)
      ? findCatalogModelById(config.modelId)
      : undefined) ??
    null;

  if (provider?.serverAdapter) {
    throw new Error(
      `${config.providerId} models are built on the server from its signed-in account, not from a key.`,
    );
  }

  if (provider && providerType && providerType !== provider.type) {
    throw new Error(
      `Provider type mismatch for ${config.providerId}: expected ${provider.type}, received ${providerType}.`,
    );
  }

  if (!providerType) {
    if (provider) {
      providerType = provider.type;
    } else {
      throw new Error(`Unknown provider: ${config.providerId}. Please provide providerType.`);
    }
  }

  // Validate API key if required
  if (requiresApiKey && !config.apiKey) {
    throw new Error(`API key required for provider: ${config.providerId}`);
  }

  // Use provided API key, or empty string for providers that don't require one
  const effectiveApiKey = config.apiKey || '';

  // Resolve base URL: explicit > provider default > SDK default
  const effectiveBaseUrl = normalizeMiniMaxAnthropicBaseUrl(
    config.providerId,
    config.baseUrl || provider?.defaultBaseUrl || undefined,
  );

  // The outbound transport. resolveModel installs a redirect-validating fetch
  // here so every hop of a request to a client-supplied base URL is re-checked;
  // without one, requests go through the global fetch exactly as before
  // (resolved at call time, so tests that stub it keep working).
  const wrapFetch = config.wrapFetch ?? ((send: typeof fetch) => send);
  const baseTransportFetch: typeof fetch = wrapFetch(
    config.fetchImpl ?? ((fetchInput, fetchInit) => globalThis.fetch(fetchInput, fetchInit)),
  );
  // See LLM_FETCH_TIMEOUT_MS: every outbound LLM request — whatever transport
  // it ends up on — carries the extended-timeout dispatcher.
  const transportFetch: typeof fetch = async (fetchInput, fetchInit) => {
    // App attribution first: gateways that support it (TokenDance) receive
    // X-App-URL on every outbound request; every other provider is untouched.
    fetchInit = withAppAttributionInit(fetchInput, fetchInit);
    // Without a key (a local or self-hosted server) the SDK still sends an
    // empty bearer token: send no Authorization header instead.
    if (!effectiveApiKey) fetchInit = withoutEmptyBearer(fetchInit);
    // A caller-supplied dispatcher (config.fetchImpl may carry one) wins over
    // ours; only inject ours when the request doesn't already carry one.
    if ((fetchInit as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher) {
      return baseTransportFetch(fetchInput, fetchInit);
    }
    let dispatcher: unknown;
    try {
      dispatcher = await getLlmDispatcher();
      warnedLlmDispatcherFailure = false;
    } catch (error) {
      // No dispatcher still beats failing the call outright — the request
      // just rides undici's default 300 s cap, as it did before this seam.
      // Warn once per failure episode so a persistent failure (not just a
      // transient one) stays visible: this mitigation silently disengaging
      // looks exactly like the original 300 s incident.
      if (!warnedLlmDispatcherFailure) {
        warnedLlmDispatcherFailure = true;
        log.warn(
          '[LLM transport] dispatcher unavailable — requests fall back to undici defaults (300 s headers timeout):',
          error,
        );
      }
      return baseTransportFetch(fetchInput, fetchInit);
    }
    return baseTransportFetch(fetchInput, {
      ...fetchInit,
      dispatcher,
    } as RequestInit);
  };

  let model: LanguageModel;

  switch (providerType) {
    case 'azure': {
      const azureOptions: Parameters<typeof createAzure>[0] = {
        apiKey: effectiveApiKey,
        baseURL: normalizeAzureBaseUrl(effectiveBaseUrl),
      };
      azureOptions.fetch = transportFetch;
      const azure = createAzure(azureOptions);
      model = azure(config.modelId);
      break;
    }

    case 'openai': {
      const useStreamingChatCompat = shouldUseOpenAIStreamingChatCompat(
        config.providerId,
        effectiveBaseUrl,
      );
      const openaiOptions: Parameters<typeof createOpenAI>[0] = {
        apiKey: effectiveApiKey,
        baseURL: effectiveBaseUrl,
        name: config.providerId,
      };

      // A custom base URL makes the `openai` slot an OpenAI-compatible gateway,
      // not the native OpenAI service. Give it the same request/response seam
      // as named compatible providers: inject the gateway's thinking control
      // and recover reasoning_content before the SDK schema can discard it.
      const usesOpenAIResponses =
        !useStreamingChatCompat && shouldUseOpenAIResponsesApi(config.providerId, config.modelId);
      const usesCompatTransport =
        config.providerId !== 'openai' ||
        (usesCustomOpenAIBaseUrl(config.baseUrl) && !usesOpenAIResponses);
      const roundTripProvider = preservesReasoning(
        config.providerId,
        config.modelId,
        effectiveBaseUrl,
      );
      const catalogThinking = getCatalogThinkingCapability(config.providerId, config.modelId);
      const deepseekAdapter = catalogThinking?.requestAdapter === 'deepseek';
      // No catalog thinking metadata: a custom provider, or an unlisted model
      // behind a gateway, which may still be a DeepSeek-style thinking model.
      const uncataloguedThinking = !catalogThinking;
      if (usesCompatTransport) {
        const providerId = config.providerId;
        const compatFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
          // Read thinking config from globalThis (set by thinking-context.ts)
          const thinkingCtx = (globalThis as Record<string, unknown>).__thinkingContext as
            | { getStore?: () => unknown }
            | undefined;
          const thinkingFromContext = thinkingCtx?.getStore?.() as ThinkingConfig | undefined;
          // Kimi Coding forces thinking with a high server-side default effort
          // that can consume the entire output budget before any slide JSON is
          // emitted. State the catalog's lowest effort explicitly when no slot
          // config was supplied; other endpoints stay unchanged. K3 aliases keep
          // the catalog `max` default elsewhere, so use `low` for them on the
          // Coding endpoint.
          const kimiCodingDefault =
            !thinkingFromContext &&
            catalogThinking?.control === 'effort' &&
            isKimiCodingBaseUrl(effectiveBaseUrl)
              ? getDefaultThinkingConfig(
                  catalogThinking.effortValues?.includes('low')
                    ? { ...catalogThinking, defaultEffort: 'low' }
                    : catalogThinking,
                )
              : undefined;
          // Preserved-reasoning providers get the catalog default injected when
          // no caller supplied one, so the wire always states the thinking mode
          // explicitly instead of relying on the provider's server-side default
          // (which decides whether reasoning_content must round-trip at all).
          const thinking =
            thinkingFromContext ??
            kimiCodingDefault ??
            (providerId === 'lemonade' || roundTripProvider
              ? getDefaultThinkingConfig(getCatalogThinkingCapability(providerId, config.modelId))
              : undefined);

          const hasRequestTools =
            !!init?.body &&
            typeof init.body === 'string' &&
            (() => {
              try {
                const tools = JSON.parse(init.body).tools;
                return Array.isArray(tools) && tools.length > 0;
              } catch {
                return false;
              }
            })();

          let thinkingDisabledOnWire = false;
          if (thinking && init?.body && typeof init.body === 'string') {
            const built = getCompatThinkingBodyParams(providerId, config.modelId, thinking, {
              hasTools: hasRequestTools,
            });
            if (built) {
              thinkingDisabledOnWire = built.disablesThinking;
              try {
                const body = JSON.parse(init.body);
                if (providerId === 'lemonade' && 'stream_options' in body) {
                  delete body.stream_options;
                }
                Object.assign(body, built.params);
                init = { ...init, body: JSON.stringify(body) };
              } catch {
                /* leave body as-is */
              }
            }
          }

          if (roundTripProvider && init?.body && typeof init.body === 'string') {
            try {
              const body = JSON.parse(init.body);
              if (thinkingDisabledOnWire) {
                stripReasoningContentInRequestBody(body);
              } else {
                restoreReasoningContentInRequestBody(body);
                if (deepseekAdapter || PROVIDERS[providerId]?.replaysReasoning) {
                  for (const message of body.messages ?? []) {
                    if (message?.role === 'assistant' && message.reasoning_content === undefined) {
                      message.reasoning_content = '';
                    }
                  }
                }
              }
              init = { ...init, body: JSON.stringify(body) };
            } catch {
              /* leave body as-is */
            }
          }
          const send = (requestInit: RequestInit | undefined) =>
            useStreamingChatCompat
              ? fetchCustomOpenAIChat(url, requestInit, transportFetch)
              : transportFetch(url, requestInit);
          let response = await send(init);

          // A thinking model the catalog does not know may reject a prior
          // tool-call turn that carries no reasoning_content (for example a
          // synthesized skill preload turn). Requests go out unchanged; only
          // on that specific rejection is the request re-sent once with an
          // empty reasoning_content on those turns.
          if (
            uncataloguedThinking &&
            !thinkingDisabledOnWire &&
            response.status === 400 &&
            typeof init?.body === 'string'
          ) {
            const errorText = await response
              .clone()
              .text()
              .catch(() => '');
            if (isReasoningContentPassBackError(errorText)) {
              const retryBody = withEmptyToolCallReasoning(init.body);
              if (retryBody !== undefined) {
                await response.body?.cancel().catch(() => {});
                init = { ...init, body: retryBody };
                response = await send(init);
              }
            }
          }

          // Recover reasoning that @ai-sdk/openai's chat schema drops: rewrite
          // streamed `reasoning_content` deltas into an inline <think> block
          // (the model below is wrapped with extractReasoningMiddleware to split
          // it back into first-class reasoning parts). No-op when absent.
          let streaming = false;
          if (init?.body && typeof init.body === 'string') {
            try {
              streaming = JSON.parse(init.body)?.stream === true;
            } catch {
              /* ignore request-body inspection failure */
            }
          }
          const normalizedReasoningResponse = streaming
            ? wrapResponseWithReasoning(response)
            : roundTripProvider
              ? await wrapJsonResponseWithReasoning(response)
              : response;

          if (providerId !== 'lemonade') {
            return normalizedReasoningResponse;
          }

          const contentType = response.headers.get('content-type') || '';
          let isStreamingRequest = false;
          if (init?.body && typeof init.body === 'string') {
            try {
              const requestBody = JSON.parse(init.body);
              isStreamingRequest = requestBody?.stream === true;
            } catch {
              /* ignore request-body inspection failure */
            }
          }

          if (isStreamingRequest) {
            // wrapResponseWithReasoning took over response.body; returning the
            // original response would hand the SDK a locked stream.
            return normalizedReasoningResponse;
          }

          try {
            const cloned = response.clone();
            const text = await cloned.text();

            try {
              JSON.parse(text);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              log.warn(
                `[Lemonade] Invalid JSON response from OpenAI-compatible path: status=${response.status}, contentType=${contentType || 'n/a'}, bodyLen=${text.length}, first=${JSON.stringify(text.slice(0, 500))}, last=${JSON.stringify(text.slice(Math.max(0, text.length - 500)))}, parseError=${message}`,
              );
            }
          } catch (error) {
            log.warn('[Lemonade] Failed to inspect JSON response body:', error);
          }

          return response;
        };
        openaiOptions.fetch = compatFetch as typeof globalThis.fetch;
      } else {
        // Native OpenAI / Responses transport: route requests through the
        // shared transport so they carry the extended-timeout dispatcher too.
        openaiOptions.fetch = transportFetch;
      }

      const openai = createOpenAI(openaiOptions);
      model = usesOpenAIResponses ? openai.responses(config.modelId) : openai.chat(config.modelId);
      // The SDK takes a model it does not know for one that cannot reason, and
      // would drop the effort and send sampling settings GPT-6 refuses.
      if (config.providerId === 'openai' && isGpt6(config.modelId)) {
        model = wrapLanguageModel({
          model,
          middleware: defaultSettingsMiddleware({
            settings: { providerOptions: { openai: { forceReasoning: true } } },
          }),
        });
      }
      // OpenAI-compatible providers (e.g. DeepSeek, Qwen), including a custom
      // gateway configured through the `openai` slot, stream reasoning
      // either as a separate `reasoning_content` field (normalized to an inline
      // <think> block by compatFetch) or as native inline <think>.
      // Split it into first-class reasoning parts so the agent stream and UI can
      // show a thinking panel and the answer text stays clean.
      if (usesCompatTransport) {
        const middleware = roundTripProvider
          ? [
              createReasoningPreservationMiddleware(),
              extractReasoningMiddleware({ tagName: 'think' }),
            ]
          : extractReasoningMiddleware({ tagName: 'think' });
        model = wrapLanguageModel({
          model,
          middleware,
        });
      }
      break;
    }

    case 'anthropic': {
      const anthropicOptions: Parameters<typeof createAnthropic>[0] = {
        baseURL: effectiveBaseUrl,
      };
      if (config.providerId === 'minimax' && effectiveApiKey.startsWith('sk-cp-')) {
        anthropicOptions.authToken = effectiveApiKey;
      } else {
        anthropicOptions.apiKey = effectiveApiKey;
      }
      if (config.providerId === 'minimax') {
        // Keep the MiniMax identity on the SDK model so thinking options resolve for any model id.
        anthropicOptions.name = 'minimax.messages';
        anthropicOptions.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
          const capability = getCatalogThinkingCapability(config.providerId, config.modelId);
          const thinkingCtx = (globalThis as Record<string, unknown>).__thinkingContext as
            | { getStore?: () => unknown }
            | undefined;
          const thinking = thinkingCtx?.getStore?.() as ThinkingConfig | undefined;

          if (
            capability?.requestAdapter === 'anthropic' &&
            capability.control !== 'none' &&
            capability.toggleable !== false &&
            getThinkingMode(thinking) === 'disabled' &&
            init?.body &&
            typeof init.body === 'string'
          ) {
            try {
              const body = JSON.parse(init.body);
              body.thinking = { type: 'disabled' };
              init = { ...init, body: JSON.stringify(body) };
            } catch {
              /* leave body as-is */
            }
          }

          return transportFetch(url, init);
        }) as typeof globalThis.fetch;
      } else {
        anthropicOptions.fetch = transportFetch;
      }

      const anthropic = createAnthropic(anthropicOptions);
      model = anthropic.chat(config.modelId);
      const defaultMaxOutputTokens =
        modelInfo?.outputWindow ??
        (hasBuiltInAnthropicSdkOutputDefault(config.modelId)
          ? undefined
          : ANTHROPIC_UNKNOWN_MODEL_MAX_OUTPUT_TOKENS);
      if (defaultMaxOutputTokens !== undefined) {
        model = wrapLanguageModel({
          model,
          middleware: {
            specificationVersion: 'v3',
            transformParams: async ({ params }) =>
              params.maxOutputTokens !== undefined
                ? params
                : { ...params, maxOutputTokens: defaultMaxOutputTokens },
          },
        });
      }
      break;
    }

    case 'bedrock': {
      const bedrock = createAmazonBedrock({
        apiKey: effectiveApiKey || undefined,
        region: resolveBedrockRegion(),
        baseURL: effectiveBaseUrl,
        credentialProvider: createBedrockCredentialProvider(),
        fetch: transportFetch,
      });
      model = bedrock(config.modelId);
      break;
    }

    case 'google': {
      const googleOptions: Parameters<typeof createGoogleGenerativeAI>[0] = {
        apiKey: effectiveApiKey,
        baseURL: effectiveBaseUrl,
      };
      if (config.proxy) {
        const proxy = config.proxy;
        const agents = new Map<number, unknown>();
        googleOptions.fetch = wrapFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
          const { ProxyAgent, fetch: undiciFetch } = (await import(
            /* webpackIgnore: true */ 'undici'
          )) as {
            ProxyAgent: new (options: { uri: string } & Record<string, unknown>) => unknown;
            fetch: (
              input: string | URL | Request,
              init?: Record<string, unknown>,
            ) => Promise<unknown>;
          };
          // Same budget as the direct dispatcher: proxied or not, this is an
          // LLM request whose headers may only arrive after minutes of thinking.
          // (http/https proxies only — undici's Socks5ProxyAgent drops these
          // options, so socks5:// proxies keep undici's default 300 s cap.)
          const timeout = llmFetchTimeoutMs();
          let agent = agents.get(timeout);
          if (!agent) {
            agent = new ProxyAgent({ uri: proxy, headersTimeout: timeout, bodyTimeout: timeout });
            agents.set(timeout, agent);
          }
          const response = await undiciFetch(input, {
            ...(init as Record<string, unknown>),
            dispatcher: agent,
          });
          return response as Response;
        }) as typeof fetch);
      } else {
        googleOptions.fetch = transportFetch;
      }
      const google = createGoogleGenerativeAI(googleOptions);
      model = google.chat(config.modelId);
      break;
    }

    default:
      throw new Error(`Unsupported provider type: ${providerType}`);
  }

  return { model, modelInfo };
}

/**
 * Deprecation notice for bare model ids (no `provider:` prefix). parseModelString
 * keeps defaulting them to `openai` for backward compatibility, but that fallback
 * is deprecated: configs should write `provider:model` explicitly. Emitted only
 * by the boot-time config validation for config-derived sites — never for
 * request-derived strings, which would let clients drive log volume.
 */
export const BARE_MODEL_ID_DEPRECATION_MSG =
  'bare model ids default to openai for backward compatibility; this fallback is deprecated — write provider:model';

/** Bare model ids already surfaced, so the deprecation fires once per unique id. */
const warnedBareModelIds = new Set<string>();

/**
 * Warn once per unique bare model id. `where` names the config site (e.g.
 * `DEFAULT_MODEL`). Callers must pass only
 * config-derived ids (the config surface is finite, so the dedupe set is
 * bounded); request-derived strings must never reach this function.
 */
export function warnBareModelIdDeprecation(bareModelId: string, where?: string): boolean {
  if (warnedBareModelIds.has(bareModelId)) return false;
  warnedBareModelIds.add(bareModelId);
  const context = where ? `${where}: ` : '';
  console.warn(`[config] ${context}${BARE_MODEL_ID_DEPRECATION_MSG} (bare id "${bareModelId}")`);
  return true;
}

/**
 * Parse model string in format "providerId:modelId" or just "modelId" (defaults to OpenAI)
 */
export function parseModelString(modelString: string): {
  providerId: ProviderId;
  modelId: string;
} {
  // Split only on the first colon to handle model IDs that contain colons
  const colonIndex = modelString.indexOf(':');

  if (colonIndex > 0) {
    return {
      providerId: modelString.slice(0, colonIndex) as ProviderId,
      modelId: modelString.slice(colonIndex + 1),
    };
  }

  // Default to OpenAI for backward compatibility (deprecated; boot-time config
  // validation warns for config-derived bare ids). Deliberately no warning
  // here: this path is reachable with request-controlled strings, which must
  // not drive logging or dedupe-set growth.
  return {
    providerId: 'openai',
    modelId: modelString,
  };
}

/**
 * Get all available models grouped by provider
 */
export function getAllModels(): {
  provider: ProviderConfig;
  models: ModelInfo[];
}[] {
  return Object.values(PROVIDERS).map((provider) => ({
    provider,
    models: provider.models,
  }));
}

/**
 * Get provider by ID
 */
export function getProvider(providerId: ProviderId): ProviderConfig | undefined {
  return PROVIDERS[providerId];
}

/**
 * Token-plan chat ids whose endpoints are not the open-platform catalogs.
 * `getModelInfo` reads this after a miss on `PROVIDERS[provider].models`.
 * Those arrays back the official presets, which list every registry row, and
 * api.moonshot.cn / Ark `/api/v3` reject these ids.
 *
 * Kimi Code (kimi.com/code/docs, 2026-10-15): `k3` aliases to `kimi-k3`.
 * Context is from that page; max output is not listed, so it is omitted.
 * `k3-256k` accepts images (not video). `kimi-for-coding` is K2.8 Preview
 * (images); the highspeed id is K2.7 Code HighSpeed at 262144 context, not
 * the open-platform highspeed row's 256000. Tool calling is not stated for
 * the two coding ids, so it stays unset.
 *
 * Ark Agent Plan (套餐概览, 2026-10-19). Not the dated direct-API snapshots:
 * the plan table lists 1024k context and 256k max output, and the model list
 * marks Seed 2.1 / Seed 2.0 Mini as 多模态理解. 1k = 1024. `kimi-k2.8-preview`
 * documents 1024k / 1024k and image input, but callers send `outputWindow` as
 * `max_tokens` without subtracting the prompt, which exceeds Ark's
 * input+output limit, so that ceiling is omitted.
 *
 * Xiaomi MiMo Token Plan (subscription page, 2026-11-23): UltraSpeed comes with
 * the Pro and Max tiers; the pay-as-you-go API offers it only on request.
 * Windows and capabilities are the model page's shared V2.6 row.
 */
const PLAN_ONLY_MODELS: Partial<Record<ProviderId, readonly ModelInfo[]>> = {
  kimi: [
    {
      id: 'k3-256k',
      name: 'Kimi K3 256K',
      contextWindow: 262144,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    {
      id: 'kimi-for-coding',
      name: 'Kimi for Coding',
      contextWindow: 1048576,
      capabilities: { streaming: true, vision: true },
    },
    {
      id: 'kimi-for-coding-highspeed',
      name: 'Kimi for Coding HighSpeed',
      contextWindow: 262144,
      capabilities: { streaming: true, vision: true },
    },
  ],
  doubao: [
    {
      id: 'doubao-seed-2.1-pro',
      name: 'Doubao Seed 2.1 Pro',
      contextWindow: 1048576,
      outputWindow: 262144,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    {
      id: 'doubao-seed-2.1-lite',
      name: 'Doubao Seed 2.1 Lite',
      contextWindow: 1048576,
      outputWindow: 262144,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    {
      id: 'doubao-seed-2.0-mini',
      name: 'Doubao Seed 2.0 Mini',
      contextWindow: 262144,
      outputWindow: 131072,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    // Console auto-router, not one model, so it has no single window.
    // The plan calls tools; image input is not a property of the router.
    {
      id: 'ark-code-latest',
      name: 'Ark Code Latest',
      capabilities: { streaming: true, tools: true, vision: false },
    },
    // Ark's model list (2026-12): 1024k context / 384k output, multimodal understanding.
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1048576,
      outputWindow: 393216,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    // Plan deepseek-v4-flash is its own 1024k/384k model. The plan page's
    // vision sentence is for deepseek-v4.1-flash, not this id, and the
    // direct deepseek-flash row has vision, so this is not an alias.
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      contextWindow: 1048576,
      outputWindow: 393216,
      capabilities: { streaming: true, tools: true, vision: false },
    },
    // Plan table 1024k/128k and 原生多模态. MiniMax-M3's own output is 32k.
    {
      id: 'minimax-m3',
      name: 'MiniMax M3',
      contextWindow: 1048576,
      outputWindow: 131072,
      capabilities: { streaming: true, tools: true, vision: true },
    },
    // 支持文本和图片输入. Output ceiling omitted; see the comment above.
    {
      id: 'kimi-k2.8-preview',
      name: 'Kimi K2.8 Preview',
      contextWindow: 1048576,
      capabilities: { streaming: true, tools: true, vision: true },
    },
  ],
  xiaomi: [
    {
      id: 'mimo-v2.6-pro-ultraspeed',
      name: 'MiMo V2.6 Pro UltraSpeed',
      contextWindow: XIAOMI_MIMO_CONTEXT_WINDOW,
      outputWindow: XIAOMI_MIMO_OUTPUT_WINDOW,
      capabilities: { streaming: true, tools: true, vision: true },
    },
  ],
};

/**
 * Search built-in provider catalogs (and plan-only rows) by model ID for custom
 * providers or custom-endpoint gateways where the provider ID does not match
 * the model's native catalog. Prefers entries that define `outputWindow` so
 * native rows win over windowless gateway copies (e.g. TokenDance).
 */
function findCatalogModelById(modelId: string): ModelInfo | undefined {
  const catalogGroups: readonly (readonly ModelInfo[])[] = [
    ...Object.values(PROVIDERS).map((provider) => provider.models),
    ...Object.values(PLAN_ONLY_MODELS).filter((models): models is readonly ModelInfo[] => !!models),
  ];

  const matchInCatalogs = (predicate: (model: ModelInfo) => boolean): ModelInfo | undefined => {
    let fallbackWithoutOutput: ModelInfo | undefined;
    for (const models of catalogGroups) {
      for (const model of models) {
        if (!predicate(model)) continue;
        if (model.outputWindow !== undefined) return model;
        fallbackWithoutOutput ??= model;
      }
    }
    return fallbackWithoutOutput;
  };

  const slashIndex = modelId.lastIndexOf('/');
  const bareId = slashIndex >= 0 ? modelId.slice(slashIndex + 1) : modelId;
  const candidates = [
    modelId,
    stripDatedModelSuffix(modelId),
    ...(bareId !== modelId ? [bareId, stripDatedModelSuffix(bareId)] : []),
  ].filter((id, index, arr) => id.length > 0 && arr.indexOf(id) === index);

  for (const candidate of candidates) {
    const exact = matchInCatalogs((model) => model.id === candidate);
    if (exact) return exact;
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const insensitive = matchInCatalogs((model) => model.id.toLowerCase() === lower);
    if (insensitive) return insensitive;
  }
  for (const candidate of candidates) {
    for (const provider of Object.values(PROVIDERS)) {
      const aliased = findModelById(provider.id, provider.models, candidate);
      if (aliased) return aliased;
    }
  }
  return undefined;
}

/**
 * Clamp a catalog/fallback outputWindow so it never equals or exceeds the
 * model's effective contextWindow (matching agent-driver-model's half-window
 * repair). Leaves valid smaller windows and undefined values untouched.
 */
export function clampOutputWindow(
  outputWindow: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (
    outputWindow === undefined ||
    contextWindow === undefined ||
    !Number.isFinite(outputWindow) ||
    !Number.isFinite(contextWindow) ||
    contextWindow < 1
  ) {
    return outputWindow;
  }
  return outputWindow >= contextWindow ? Math.max(1, Math.floor(contextWindow / 2)) : outputWindow;
}

/**
 * Get model info
 */
export function getModelInfo(providerId: ProviderId, modelId: string): ModelInfo | undefined {
  const provider = PROVIDERS[providerId];
  if (!provider) {
    const customLocal = findModelById(providerId, getProviderConfig(providerId)?.models, modelId);
    if (customLocal?.outputWindow !== undefined) return customLocal;
    const catalogMatch = findCatalogModelById(modelId);
    if (customLocal && catalogMatch) {
      const contextWindow = customLocal.contextWindow ?? catalogMatch.contextWindow;
      const outputWindow = clampOutputWindow(catalogMatch.outputWindow, contextWindow);
      return {
        ...catalogMatch,
        ...customLocal,
        outputWindow,
        contextWindow,
        capabilities: catalogMatch.capabilities
          ? { ...catalogMatch.capabilities, ...customLocal.capabilities }
          : customLocal.capabilities,
      };
    }
    return customLocal ?? catalogMatch;
  }

  const local = findModelById(providerId, provider.models, modelId);
  if (local) return local;

  const planOnly = findModelById(providerId, PLAN_ONLY_MODELS[providerId], modelId);
  if (planOnly) return planOnly;

  const borrowedId = getCatalogAliasModelId(providerId, modelId);
  if (!borrowedId) return undefined;

  // Native catalogs are declared before gateway copies (TokenDance), so the
  // first exact id keeps the row that stores output windows.
  for (const candidate of Object.values(PROVIDERS)) {
    const match = candidate.models.find((model) => model.id === borrowedId);
    if (match) return match;
  }
  return undefined;
}
