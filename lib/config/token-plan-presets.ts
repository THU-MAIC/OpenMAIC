/**
 * Token Plan presets — multi-modal.
 *
 * A token plan (e.g. MiniMax) is often a single key that spans LLM + image +
 * video + TTS + ASR + document parsing + web search + web fetch. A preset declares, per modality, the
 * target provider id + base URL in that modality's registry. "One-click apply" fills the key into
 * every declared modality and lights it up; modalities not declared here are
 * simply "not adapted yet" (at our best — add an entry later to extend).
 *
 * Data-driven by design: adding a vendor/token-plan, or extending one to a new
 * modality, is one entry here — no code changes (plan's extensibility principle).
 */

import { OLIVE_API_BASE_URL, OLIVE_ORIGIN } from '@/lib/config/olive';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import type { ProviderType } from '@/lib/types/provider';

/** Loose grouping for the preset list UI. */
export type PresetCategory = 'official' | 'aggregator' | 'token_plan' | 'third_party';

/** The modalities a token plan can be applied to. */
export type TokenPlanModality =
  | 'llm'
  | 'image'
  | 'video'
  | 'tts'
  | 'asr'
  | 'document'
  | 'webSearch'
  | 'webFetch';

/** Where a token plan maps in one modality's provider registry. */
export interface TokenPlanModalityTarget {
  /** Provider id in that modality's registry (e.g. 'minimax-image'). */
  providerId: string;
  /** Base URL to fill for this modality. */
  baseUrl: string;
  /** LLM only: API protocol → app providerType. */
  apiFormat?: ProviderType;
  /**
   * LLM only: explicit /models URL override (optional). */
  modelsUrl?: string;
  /** LLM only: false when the plan's endpoint has no /models route to probe. */
  supportsModelDiscovery?: false;
  /**
   * Model ids the plan offers in this modality, listed best-first. These are
   * seeded directly into the provider config as the plan's curated catalogue —
   * NOT probed. Tier-gated ids (a lower plan tier may not include the top model)
   * stay in the list and simply error at generation time if the tier excludes
   * them; we never silently drop a model the user paid for.
   */
  defaultModels?: string[];
  /**
   * LLM/TTS: the plan's recommended default model — for LLM the mainline model
   * (defaults to `defaultModels[0]`), for TTS the model the plan enables.
   */
  defaultModelId?: string;
  /**
   * LLM only: per-stage recommended models, applied as user-level stage routes
   * (e.g. 'scene-content:slide' → the plan's courseware model). Stage keys live
   * in the LLM_STAGES whitelist; ids must also appear in `defaultModels` so the
   * route's model is selectable.
   */
  stageRoutes?: Record<string, string>;
}

/**
 * How a plan is connected by signing in to an account rather than with a typed
 * key. The provider serves the standard paths under `origin`
 * (`/oauth/authorize`, `/oauth/token`, `/oauth/device_authorization`,
 * `/oauth/revoke`), knows this app as a public client that may return to
 * `http://127.0.0.1:<any port>/oauth/<plan id>/callback`, and issues an access
 * token that serves as the plan's key.
 */
export interface TokenPlanAccount {
  origin: string;
  clientId: string;
  /** Space-separated, as requested. */
  scope: string;
}

export interface TokenPlanPreset {
  /** Stable id (React key, derives custom LLM provider id). */
  id: string;
  /** Display name. */
  name: string;
  /** Optional vendor/docs link. */
  websiteUrl?: string;
  /** What the vendor calls the site `websiteUrl` opens, when not a console. */
  consoleKind?: 'portal' | 'platform' | 'subscription';
  /**
   * Optional plan subscription links (domestic / international). Rendered as a
   * links row in the plan panel; `websiteUrl` stays the generic manage-account
   * link.
   */
  subscribeUrls?: { domestic: string; international: string };
  /** Set for a plan connected by signing in; it then takes no typed key. */
  account?: TokenPlanAccount;
  /** Example key prefix shown in the settings input placeholder. */
  apiKeyPlaceholder?: string;
  /** Icon path under /public (optional). */
  icon?: string;
  category: PresetCategory;
  /**
   * The region whose accounts the plan's endpoints serve: the Token Plan page
   * lists a plan under that region only. Unset for a vendor with one global
   * endpoint, listed under both. A vendor whose domestic and international
   * sites take different keys has one plan per region, each with its own
   * endpoints, so switching regions never mixes the two.
   */
  region?: TokenPlanRegion;
  /** Per-modality apply targets. Only declared modalities get lit up. */
  modalities: Partial<Record<TokenPlanModality, TokenPlanModalityTarget>>;
}

/** The two sides of the Token Plan page: mainland China accounts, and the rest. */
export type TokenPlanRegion = 'domestic' | 'international';

/** Whether the Token Plan page lists a plan under a region. */
export function tokenPlanInRegion(plan: TokenPlanPreset, region: TokenPlanRegion): boolean {
  return !plan.region || plan.region === region;
}

/** Human-facing order of modalities in the apply result. */
export const MODALITY_ORDER: TokenPlanModality[] = [
  'llm',
  'image',
  'video',
  'tts',
  'asr',
  'document',
  'webSearch',
  'webFetch',
];

/**
 * Built-in token plans.
 *
 * Scoped to TRUE token plans — a single key that spans multiple modalities.
 * Single-modality LLM providers (aggregators like OpenRouter, vendor-direct like
 * GLM/Qwen) are deliberately NOT here: they're ordinary API providers already
 * covered by the add-provider flow, and listing them under "Token Plan"
 * muddied the "one key, every modality" promise.
 *
 * - Olive: LLM/image/video/TTS/ASR/document/web-search/web-fetch, connected by signing in.
 * - TokenDance: LLM/image/video/TTS/web-search through one gateway key.
 * - MiniMax: LLM/image/video/TTS/web-search adapters.
 * - Volcengine Ark Agent Plan: LLM/image/video/TTS/web-search via the plan key.
 * - Xiaomi MiMo Token Plan: LLM/TTS/ASR via the plan key.
 * - Kimi Coding Plan: LLM/web-search/web-fetch via the plan key.
 * - DeepSeek: LLM/TTS/ASR/document OCR/web-search/web-fetch via one platform API key.
 *
 * MiniMax, Xiaomi MiMo and Kimi each have an international plan beside the
 * domestic one, on the international endpoints (MiniMax's domestic endpoints
 * reject an international key). TokenDance and Ark have no international
 * counterpart a plan key reaches; DeepSeek has one global endpoint.
 */
export const TOKEN_PLAN_PRESETS: TokenPlanPreset[] = [
  // ── Connected by signing in to an account ─────────────────────────────────
  {
    // One capability name per modality: the service decides what serves it.
    id: 'olive',
    name: 'Olive',
    websiteUrl: `${OLIVE_ORIGIN}/subscription`,
    consoleKind: 'subscription',
    account: {
      origin: OLIVE_ORIGIN,
      clientId: 'openmaic-self-hosted',
      scope: 'model:invoke subscription:read subscription:purchase',
    },
    icon: '/logos/olive.svg',
    category: 'token_plan',
    region: 'domestic',
    modalities: {
      llm: {
        providerId: 'olive',
        baseUrl: OLIVE_API_BASE_URL,
        apiFormat: 'openai',
        defaultModels: ['olive-chat'],
      },
      image: {
        providerId: 'openai-image',
        baseUrl: OLIVE_API_BASE_URL,
        defaultModels: ['olive-image'],
      },
      video: {
        providerId: 'olive-video',
        baseUrl: OLIVE_API_BASE_URL,
        defaultModels: ['olive-video'],
      },
      tts: { providerId: 'olive-tts', baseUrl: OLIVE_API_BASE_URL, defaultModels: ['olive-tts'] },
      asr: {
        providerId: 'openai-whisper',
        baseUrl: OLIVE_API_BASE_URL,
        defaultModels: ['olive-asr'],
      },
      document: { providerId: 'olive-document', baseUrl: OLIVE_API_BASE_URL },
      webSearch: { providerId: 'olive', baseUrl: OLIVE_API_BASE_URL },
      webFetch: { providerId: 'olive', baseUrl: OLIVE_API_BASE_URL },
    },
  },

  // ── Gateway token plan (one key, vendor wire formats) ─────────────────────
  {
    // TokenDance is a model gateway. Chat and image generation are
    // OpenAI-compatible at /gateway/v1; the same key also authenticates
    // vendor-protocol routes on the same host that keep each vendor's wire
    // format, so the existing adapters are reused with the route prefix as
    // their base URL: Ark (/gateway/ark/v3) for Seedream, MiniMax
    // (/gateway/minimax) for TTS and video, Bocha (/gateway/bocha) for web
    // search. The public catalogue is listed at /gateway/v1/models. Video
    // models are the H3 family, which only speak MiniMax's v2 task API.
    id: 'tokendance',
    name: 'TokenDance',
    websiteUrl: 'https://tokendance.space',
    consoleKind: 'portal',
    apiKeyPlaceholder: 'sk-...',
    icon: '/logos/tokendance.svg',
    category: 'token_plan',
    region: 'domestic',
    modalities: {
      llm: {
        providerId: 'tokendance',
        baseUrl: 'https://tokendance.space/gateway/v1',
        apiFormat: 'openai',
        // The plan's own model family is its primary course-generation set: base
        // drives the mainline while slide/interactive cover courseware and
        // interactive pages; the Pro agent runs on DeepSeek V4.1 Flash.
        defaultModels: [
          'cogevol-base',
          'cogevol-slide-0828',
          'cogevol-interactive-0828',
          'deepseek-v4.1-flash',
          'deepseek-v4-pro',
          'glm-5.3',
          'kimi-k3',
          'qwen3.8-max',
          'seed-2.1-pro',
          'minimax-m3',
        ],
        defaultModelId: 'cogevol-base',
        stageRoutes: {
          'scene-content:slide': 'cogevol-slide-0828',
          'scene-content:interactive': 'cogevol-interactive-0828',
          // The Pro agent needs dependable tool calling: a general model.
          'maic-agent-driver': 'deepseek-v4.1-flash',
        },
      },
      image: {
        providerId: 'seedream',
        baseUrl: 'https://tokendance.space/gateway/ark/v3',
        defaultModels: ['seedream-5.0-flash', 'seedream-5.0-pro'],
      },
      video: {
        providerId: 'minimax-video',
        baseUrl: 'https://tokendance.space/gateway/minimax',
        defaultModels: ['minimax-h3', 'minimax-h3-max'],
      },
      tts: {
        providerId: 'minimax-tts',
        baseUrl: 'https://tokendance.space/gateway/minimax',
        defaultModelId: 'minimax-speech-2.8-turbo',
        defaultModels: ['minimax-speech-2.8-turbo', 'minimax-speech-2.8-hd'],
      },
      webSearch: {
        providerId: 'bocha',
        baseUrl: 'https://tokendance.space/gateway/bocha',
      },
    },
  },

  // ── Full-set token plan (template) ────────────────────────────────────────
  {
    id: 'minimax',
    name: 'MiniMax',
    websiteUrl: 'https://platform.minimaxi.com',
    apiKeyPlaceholder: 'sk-...',
    icon: '/logos/minimax.svg',
    category: 'token_plan',
    region: 'domestic',
    modalities: {
      llm: {
        providerId: 'minimax',
        baseUrl: 'https://api.minimaxi.com/anthropic/v1',
        apiFormat: 'anthropic',
        defaultModels: [
          'MiniMax-M4',
          'MiniMax-M3.1-Flash',
          'DeepSeek-Flash',
          'MiniMax-M3',
          'MiniMax-M2.7',
          'MiniMax-M2.7-highspeed',
          'MiniMax-M2.5',
          'MiniMax-M2.5-highspeed',
          'MiniMax-M2.1',
          'MiniMax-M2.1-highspeed',
          'MiniMax-M2',
        ],
      },
      image: {
        providerId: 'minimax-image',
        baseUrl: 'https://api.minimaxi.com',
        defaultModels: ['image-01', 'image-01-live'],
      },
      video: {
        providerId: 'minimax-video',
        baseUrl: 'https://api.minimaxi.com',
        defaultModels: ['MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-02', 'T2V-01-Director', 'T2V-01'],
      },
      tts: {
        providerId: 'minimax-tts',
        baseUrl: 'https://api.minimaxi.com',
        defaultModelId: 'speech-2.8-turbo',
        defaultModels: [
          'speech-2.8-hd',
          'speech-2.8-turbo',
          'speech-2.6-hd',
          'speech-2.6-turbo',
          'speech-02-hd',
          'speech-02-turbo',
        ],
      },
      webSearch: { providerId: 'minimax', baseUrl: 'https://api.minimaxi.com' },
    },
  },
  {
    // MiniMax's international site (platform.minimax.io): the same APIs on
    // api.minimax.io, authenticated by the M Plan key (`sk-cp-`); a
    // pay-as-you-go key (`sk-api-`) is charged to the account balance instead.
    // The international site no longer serves MiniMax-M2.1 or MiniMax-M2.
    // Lower tiers may include no video model; generation then reports the
    // tier, as with the domestic plan.
    id: 'minimax-intl',
    name: 'MiniMax',
    websiteUrl: 'https://platform.minimax.io',
    apiKeyPlaceholder: 'sk-cp-...',
    icon: '/logos/minimax.svg',
    category: 'token_plan',
    region: 'international',
    modalities: {
      llm: {
        providerId: 'minimax',
        baseUrl: 'https://api.minimax.io/anthropic/v1',
        apiFormat: 'anthropic',
        defaultModels: [
          'MiniMax-M4',
          'MiniMax-M3.1-Flash',
          'DeepSeek-Flash',
          'MiniMax-M3',
          'MiniMax-M2.7',
          'MiniMax-M2.7-highspeed',
          'MiniMax-M2.5',
          'MiniMax-M2.5-highspeed',
        ],
      },
      image: {
        providerId: 'minimax-image',
        baseUrl: 'https://api.minimax.io',
        defaultModels: ['image-01', 'image-01-live'],
      },
      video: {
        providerId: 'minimax-video',
        baseUrl: 'https://api.minimax.io',
        defaultModels: ['MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-02', 'T2V-01-Director', 'T2V-01'],
      },
      tts: {
        providerId: 'minimax-tts',
        baseUrl: 'https://api.minimax.io',
        defaultModelId: 'speech-2.8-turbo',
        defaultModels: [
          'speech-2.8-hd',
          'speech-2.8-turbo',
          'speech-2.6-hd',
          'speech-2.6-turbo',
          'speech-02-hd',
          'speech-02-turbo',
        ],
      },
      webSearch: { providerId: 'minimax', baseUrl: 'https://api.minimax.io' },
    },
  },

  // ── Vendor token plans (LLM; one key, often spans many models) ────────────
  {
    // Volcengine Ark Agent Plan. The ark--prefixed plan key authenticates only
    // against the dedicated /api/plan endpoint (OpenAI-compatible at
    // /api/plan/v3); the general /api/v3 and Coding Plan /api/coding endpoints
    // reject it ("API key format is incorrect"). The plan exposes no /models
    // route (it answers 401, even to a valid key), so discovery is off and we
    // carry the published model set as the curated catalogue.
    // ark-code-latest is an auto-routing alias valid on every tier; lower tiers
    // may not include every model below — those simply error at generation, no
    // silent pruning.
    id: 'volcengine-ark',
    name: '火山方舟 Agent Plan',
    websiteUrl: 'https://console.volcengine.com/ark',
    apiKeyPlaceholder: 'ark-...',
    icon: '/logos/volcengine.svg',
    category: 'token_plan',
    region: 'domestic',
    modalities: {
      llm: {
        providerId: 'doubao',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        apiFormat: 'openai',
        supportsModelDiscovery: false,
        defaultModels: [
          'doubao-seed-2.1-pro',
          'doubao-seed-2.1-lite',
          'ark-code-latest',
          'doubao-seed-2.0-mini',
          'deepseek-v4-pro',
          'deepseek-v4-flash',
          'minimax-m3',
          'glm-5.3',
          'kimi-k3',
          'kimi-k2.8-preview',
          'kimi-k2.7-code',
        ],
        defaultModelId: 'doubao-seed-2.1-pro',
      },
      // Image: the plan uses dotted aliases rather than dated catalog ids.
      // The adapter routes /api/plan/v3 to /images/generations.
      image: {
        providerId: 'seedream',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        defaultModels: ['doubao-seedream-5.0-pro'],
      },
      // Video: lower tiers can reject a model with UnsupportedModel;
      // generation-time errors reflect the user's actual plan tier.
      video: {
        providerId: 'seedance',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        defaultModels: ['doubao-seedance-2.0-mini', 'doubao-seedance-2.0'],
      },
      // Web search: 豆包搜索 (Custom 版). Unlike the LLM/image/video modalities,
      // this lives on its OWN host (open.feedcoopapi.com, not the ark plan
      // endpoint) and authenticates with the same Agent Plan key as a Bearer
      // token (verified). 500 free calls/month per Volcengine account.
      webSearch: {
        providerId: 'doubao',
        baseUrl: 'https://open.feedcoopapi.com',
      },
      // TTS: Doubao Seed-TTS 2.0. Yet another host (openspeech.bytedance.com)
      // with its own auth — the Agent Plan single key goes in `X-Api-Key` on the
      // /api/plan/tts endpoint (verified: the normal /api/v3/tts endpoint 401s a
      // plan key, and the plan endpoint rejects Bearer). The doubao-tts adapter
      // detects the single-key (no colon) shape and switches to X-Api-Key auth.
      tts: {
        providerId: 'doubao-tts',
        baseUrl: 'https://openspeech.bytedance.com/api/v3/plan/tts',
        defaultModelId: 'seed-tts-2.0',
        defaultModels: ['seed-tts-2.0'],
      },
    },
  },
  // ── Xiaomi MiMo Token Plan ──────────────────────────────────────────────
  // The plan key (`tp-` / `ttp-`) authenticates only against the plan's own
  // hosts; the pay-as-you-go host (api.xiaomimimo.com) takes a separate `sk-`
  // key, so the plan gets its own `xiaomi-token-plan` preset beside a personal
  // `xiaomi` provider. The plan's console shows each subscription its base URL
  // on one of three clusters: mainland China (token-plan-cn), Singapore
  // (token-plan-sgp) or Europe (token-plan-ams), all with the OpenAI-compatible
  // `/v1` path used here
  // (https://mimo.mi.com/static/docs/tokenplan/Token%20Plan/quick-access.md).
  // Chat, TTS and ASR share that base, so a provider in openmaic.yml can set
  // its `baseUrl` to another cluster for all three. UltraSpeed comes with the
  // Pro and Max tiers only. The voice clone and voice design TTS models have
  // no adapter. Image, video and search are not declared and stay untouched.
  {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    websiteUrl: 'https://platform.xiaomimimo.com',
    consoleKind: 'platform',
    apiKeyPlaceholder: 'tp-...',
    icon: '/logos/xiaomi.svg',
    category: 'token_plan',
    region: 'domestic',
    modalities: {
      llm: {
        providerId: 'xiaomi',
        baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
        apiFormat: 'openai',
        defaultModels: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
        defaultModelId: 'mimo-v2.6-pro',
      },
      tts: {
        providerId: 'xiaomi-tts',
        baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
        defaultModelId: 'mimo-v2.5-tts',
        defaultModels: ['mimo-v2.5-tts'],
      },
      asr: {
        providerId: 'xiaomi-asr',
        baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
        defaultModelId: 'mimo-v2.5-asr',
        defaultModels: ['mimo-v2.5-asr'],
      },
    },
  },
  {
    // The same plan on the Singapore cluster, for subscriptions outside
    // mainland China. A Europe subscription has no preset of its own yet.
    id: 'xiaomi-intl',
    name: 'Xiaomi MiMo',
    websiteUrl: 'https://platform.xiaomimimo.com',
    consoleKind: 'platform',
    apiKeyPlaceholder: 'tp-...',
    icon: '/logos/xiaomi.svg',
    category: 'token_plan',
    region: 'international',
    modalities: {
      llm: {
        providerId: 'xiaomi',
        baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
        apiFormat: 'openai',
        defaultModels: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
        defaultModelId: 'mimo-v2.6-pro',
      },
      tts: {
        providerId: 'xiaomi-tts',
        baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
        defaultModelId: 'mimo-v2.5-tts',
        defaultModels: ['mimo-v2.5-tts'],
      },
      asr: {
        providerId: 'xiaomi-asr',
        baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
        defaultModelId: 'mimo-v2.5-asr',
        defaultModels: ['mimo-v2.5-asr'],
      },
    },
  },
  // ── Kimi Coding Plan ────────────────────────────────────────────────────
  // The Coding Plan key authenticates against the plan's DEDICATED
  // endpoint (https://www.kimi.com/code/docs/) — api.kimi.com/coding/v1,
  // international api.kimi.ai/coding/v1 — NOT Moonshot's Open Platform
  // (api.moonshot.cn/v1): sending plan keys there fails with
  // "Not found the model kimi-for-coding or Permission denied" (review P0 on
  // #1664). The plan uses the existing `kimi` registry adapters for chat,
  // search and fetch, with one Coding Plan key and base URL. Its workspace
  // provider uses the `kimi-coding-plan` preset, keeping personal Kimi keys
  // separate. Connecting intentionally takes over the declared slots (see
  // #1645), subject to administrator locks and the user's conflict choice;
  // disconnecting removes the plan's assignments and restores server defaults
  // (the implicit builtin reader for fetch when no reader was configured).
  // The mainline defaults to `kimi-for-coding`; every follow-mainline LLM
  // station inherits it. Image/video/TTS are not declared and stay untouched.
  // Priority note: ranked below the multi-modal plans, so Kimi yields only
  // slots that a higher-priority connected plan also recommends.
  {
    id: 'kimi',
    name: 'Kimi',
    websiteUrl: 'https://www.kimi.com/code?aff=openmaic',
    subscribeUrls: {
      domestic: 'https://www.kimi.com/code?aff=openmaic',
      international: 'https://www.kimi.ai/code?aff=openmaic',
    },
    apiKeyPlaceholder: 'sk-...',
    icon: '/logos/kimi.png',
    category: 'token_plan',
    region: 'domestic',
    modalities: {
      llm: {
        providerId: 'kimi',
        baseUrl: 'https://api.kimi.com/coding/v1',
        apiFormat: 'openai',
        defaultModels: ['k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed'],
        defaultModelId: 'kimi-for-coding',
      },
      webSearch: { providerId: 'kimi', baseUrl: 'https://api.kimi.com/coding/v1' },
      webFetch: { providerId: 'kimi', baseUrl: 'https://api.kimi.com/coding/v1' },
    },
  },
  {
    // Kimi Code on the international site (kimi.ai/code): the same plan
    // endpoint and model ids on api.kimi.ai/coding/v1.
    id: 'kimi-intl',
    name: 'Kimi',
    websiteUrl: 'https://www.kimi.ai/code?aff=openmaic',
    apiKeyPlaceholder: 'sk-...',
    icon: '/logos/kimi.png',
    category: 'token_plan',
    region: 'international',
    modalities: {
      llm: {
        providerId: 'kimi',
        baseUrl: 'https://api.kimi.ai/coding/v1',
        apiFormat: 'openai',
        defaultModels: ['k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed'],
        defaultModelId: 'kimi-for-coding',
      },
      webSearch: { providerId: 'kimi', baseUrl: 'https://api.kimi.ai/coding/v1' },
      webFetch: { providerId: 'kimi', baseUrl: 'https://api.kimi.ai/coding/v1' },
    },
  },
  // ── DeepSeek (last = lowest priority) ───────────────────────────────────
  // Pay-as-you-go rather than a subscription, but one DeepSeek platform key
  // covers chat, speech synthesis (/v1/tools/tts), speech recognition
  // (/v1/tools/asr), document OCR (/v1/tools/ocr), web search
  // (/v1/tools/search) and web fetch (/v1/tools/fetch) on the same official
  // endpoint, through the existing `deepseek*` registry adapters. The endpoint
  // is the one a personal `deepseek` provider uses; the plan still gets its
  // own `deepseek-token-plan` preset so connecting and disconnecting it never
  // touches a personal DeepSeek provider (and so a personal key does not count
  // as a connected plan). The mainline defaults to `deepseek-flash` (vision,
  // tool calling); every follow-mainline LLM station inherits it. The speech
  // and OCR tools have no model parameter, so their slots get the provider
  // itself. Image and video are not declared and stay untouched.
  // Priority note: placed LAST in TOKEN_PLAN_PRESETS, so DeepSeek yields the
  // slots any other connected plan also recommends.
  {
    id: 'deepseek',
    name: 'DeepSeek',
    websiteUrl: 'https://platform.deepseek.com',
    consoleKind: 'platform',
    apiKeyPlaceholder: 'sk-...',
    icon: '/logos/deepseek.svg',
    category: 'token_plan',
    modalities: {
      llm: {
        providerId: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiFormat: 'openai',
        defaultModels: ['deepseek-flash', 'deepseek-v4-pro'],
        defaultModelId: 'deepseek-flash',
      },
      tts: { providerId: 'deepseek-tts', baseUrl: 'https://api.deepseek.com/v1' },
      asr: { providerId: 'deepseek-asr', baseUrl: 'https://api.deepseek.com/v1' },
      document: { providerId: 'deepseek-ocr', baseUrl: 'https://api.deepseek.com/v1' },
      webSearch: { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
      webFetch: { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
    },
  },
];

/** Preset category display order. */
export const PRESET_CATEGORY_ORDER: PresetCategory[] = [
  'token_plan',
  'aggregator',
  'third_party',
  'official',
];

/**
 * Fingerprint of everything a preset seeds (model catalogues, default model,
 * stage routes). Recorded on apply; when the shipped preset data changes, the
 * fingerprint changes and the app re-seeds enabled plans on next load — so
 * users who enabled a plan before a preset update still get the new defaults
 * without re-applying. Credentials are deliberately excluded: only the user's
 * key ever writes those.
 */
export function tokenPlanSeedFingerprint(preset: TokenPlanPreset): string {
  const m = preset.modalities;
  return JSON.stringify({
    llm: [m.llm?.defaultModelId, m.llm?.defaultModels, m.llm?.stageRoutes],
    image: m.image?.defaultModels,
    video: m.video?.defaultModels,
    tts: [m.tts?.defaultModelId, m.tts?.defaultModels],
  });
}

/** Whether a provider preset is a plan connected by signing in, which takes no typed key. */
export function isAccountPlanPreset(presetId: string): boolean {
  return TOKEN_PLAN_PRESETS.some((plan) => plan.account && tokenPlanPresetId(plan.id) === presetId);
}

/** Whether an address is the service of a plan connected by signing in. */
export function isAccountPlanAddress(baseUrl: string | undefined): boolean {
  return (
    !!baseUrl &&
    TOKEN_PLAN_PRESETS.some(
      (plan) =>
        plan.account &&
        Object.values(plan.modalities).some((modality) => modality?.baseUrl === baseUrl),
    )
  );
}

/**
 * Whether a registry entry exists for one account plan only. Such an entry is
 * named after its plan (`<plan id>` or `<plan id>-<service>`); it takes no key
 * of its own, so it is not offered as a service by itself.
 */
export function isAccountPlanService(registryId: string): boolean {
  return TOKEN_PLAN_PRESETS.some(
    (plan) => plan.account && (registryId === plan.id || registryId.startsWith(`${plan.id}-`)),
  );
}
