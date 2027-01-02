/**
 * Audio Provider Type Definitions
 *
 * Unified types for TTS (Text-to-Speech) and ASR (Automatic Speech Recognition)
 * with extensible architecture to support multiple providers.
 *
 * Currently Supported TTS Providers:
 * - OpenAI TTS (https://platform.openai.com/docs/guides/text-to-speech)
 * - Azure TTS (https://learn.microsoft.com/en-us/azure/ai-services/speech-service/text-to-speech)
 * - GLM TTS (https://docs.bigmodel.cn/cn/guide/models/sound-and-video/glm-tts)
 * - Qwen TTS (https://bailian.console.aliyun.com/)
 * - Doubao TTS (https://www.volcengine.com/docs/6561/1257543)
 * - Google Gemini TTS (https://ai.google.dev/gemini-api/docs/speech-generation)
 * - Browser Native TTS (Web Speech API, client-side only)
 *
 * Currently Supported ASR Providers:
 * - OpenAI Whisper (https://platform.openai.com/docs/guides/speech-to-text)
 * - Browser Native (Web Speech API, client-side only)
 * - Qwen ASR (DashScope API)
 * - Azure STT (https://learn.microsoft.com/azure/ai-services/speech-service/fast-transcription-create)
 *
 * Future Provider Support (extensible):
 * - ElevenLabs TTS/ASR (https://elevenlabs.io/docs)
 * - Fish Audio TTS (https://fish.audio/docs)
 * - Cartesia TTS (https://cartesia.ai/docs)
 * - PlayHT TTS (https://docs.play.ht/)
 * - AssemblyAI ASR (https://www.assemblyai.com/docs)
 * - Deepgram ASR (https://developers.deepgram.com/docs)
 *
 * HOW TO ADD A NEW PROVIDER:
 *
 * Step 1: Add provider ID to the union type
 *   - For TTS: Add to TTSProviderId below
 *   - For ASR: Add to ASRProviderId below
 *
 * Step 2: Add provider configuration to constants.ts
 *   - Define provider metadata (name, icon, voices, formats, etc.)
 *   - Add to TTS_PROVIDERS or ASR_PROVIDERS registry
 *
 * Step 3: Implement provider logic in tts-providers.ts or asr-providers.ts
 *   - Add case to generateTTS() or transcribeAudio() switch statement
 *   - Implement API call logic for the new provider
 *
 * Step 4: Add i18n translations
 *   - Add provider name translations in lib/i18n.ts
 *   - Format: `provider{ProviderName}TTS` or `provider{ProviderName}ASR`
 *
 * Step 5 (Optional): Create client-side hook if needed
 *   - For browser-only providers, create hooks like use-browser-tts.ts
 *   - Export from lib/hooks/
 *
 * Example: Adding ElevenLabs TTS
 * ================================
 * 1. Add 'elevenlabs-tts' to TTSProviderId union type
 * 2. In constants.ts:
 *    TTS_PROVIDERS['elevenlabs-tts'] = {
 *      id: 'elevenlabs-tts',
 *      name: 'ElevenLabs',
 *      requiresApiKey: true,
 *      defaultBaseUrl: 'https://api.elevenlabs.io/v1',
 *      icon: '/elevenlabs.svg',
 *      voices: [...],
 *      supportedFormats: ['mp3', 'pcm'],
 *      speedRange: { min: 0.5, max: 2.0, default: 1.0 }
 *    }
 * 3. In tts-providers.ts:
 *    case 'elevenlabs-tts':
 *      return await generateElevenLabsTTS(config, text);
 * 4. In i18n.ts:
 *    providerElevenLabsTTS: 'ElevenLabs TTS' / 'ElevenLabs Text-to-Speech'
 */

import type { VoiceDesign } from '@/lib/audio/voice-design';

// ============================================================================
// TTS (Text-to-Speech) Types
// ============================================================================

/**
 * TTS Provider IDs
 *
 * Add new TTS providers here as union members.
 * Keep in sync with TTS_PROVIDERS registry in constants.ts
 */
export type BuiltInTTSProviderId =
  | 'openai-tts'
  | 'azure-tts'
  | 'glm-tts'
  | 'qwen-tts'
  | 'voxcpm-tts'
  | 'doubao-tts'
  | 'elevenlabs-tts'
  | 'minimax-tts'
  | 'xiaomi-tts'
  | 'deepseek-tts'
  | 'lokutor-tts'
  | 'olive-tts'
  | 'google-tts'
  | 'lemonade-tts'
  | 'browser-native-tts';

export type TTSProviderId = BuiltInTTSProviderId | `custom-tts-${string}`;

/**
 * Voice information for TTS
 */
export interface TTSVoiceInfo {
  id: string;
  name: string;
  language: string;
  localeName?: string; // Language name in its native script (e.g., "中文（简体，中国）", "日本語")
  gender?: 'male' | 'female' | 'neutral';
  description?: string;
  /** Model IDs this voice is compatible with. Undefined = all models. */
  compatibleModels?: string[];
}

/**
 * TTS Provider Configuration
 */
export interface TTSProviderConfig {
  id: TTSProviderId;
  name: string;
  requiresApiKey: boolean;
  /** The provider can list cloud voices when the caller supplies the account. */
  supportsAccountVoices?: boolean;
  /** The provider's paginated account voice listing includes every playable saved voice. */
  accountVoiceCatalogueComplete?: boolean;
  /** Explicit deployment or workspace `voices` catalogues exclude locally saved clones. */
  configuredCatalogueExcludesSavedVoices?: boolean;
  /**
   * Preserve deployment-scoped roster bindings that cannot be rediscovered from a personal
   * catalogue or recognized by voice-ID prefix, unless an explicit `voices` list restricts them.
   */
  allowUnverifiedDeploymentRosterVoices?: boolean;
  /** Retry a rejected voice when workspace settings are reloaded, even if masked credentials look identical. */
  scopeVoiceRejectionsToSettings?: boolean;
  defaultBaseUrl?: string;
  icon?: string;
  /**
   * Declared exclusion from the agent-facing voice catalog. A provider flagged
   * here (e.g. a paid showcase whose presets must never be offered to the
   * agent) is dropped from `list_voices` / `set_roster` binding validation
   * even when it is served and keyed — an explicit mechanism, not "no env so
   * absent". Session-registered clones of the provider remain bindable when a
   * registration adapter is configured (see the agent catalog assembly).
   */
  excludeFromAgentVoiceCatalog?: boolean;
  /**
   * True when the provider has NO deployment default voice: its only
   * synthesizable voices are the ones registered at runtime. Such a provider's
   * registered voices stay in the catalog regardless of clone-synthesis
   * capability, because they are the only voices that provider can produce.
   */
  requiresRegisteredVoice?: boolean;
  /**
   * Available models. Empty array means provider has no model concept (e.g.
   * Azure, Browser Native), unless `fallbackModelId` says otherwise.
   */
  models: Array<{ id: string; name: string }>;
  /** Default model ID used when user hasn't selected one. Empty string if no models. */
  defaultModelId: string;
  /**
   * The model the adapter sends when a request names none, for a provider
   * that offers no default model (an adapter for custom endpoints). It is not
   * offered for selection; a reference to the provider alone means it, for
   * authorization as for the request.
   */
  fallbackModelId?: string;
  voices: TTSVoiceInfo[];
  supportedFormats: string[]; // ['mp3', 'wav', 'opus', etc.]
  /**
   * The request path under `defaultBaseUrl` the provider posts to, shown in
   * the settings request-URL hint. Omitted when there is no single fixed
   * path.
   */
  endpointPath?: string;
  speedRange?: {
    min: number;
    max: number;
    default: number;
  };
  /**
   * `false` when the provider ignores the requested speed, which locks the speed
   * control in settings. Omitted means speed is supported; a missing
   * `speedRange` does not imply the opposite.
   */
  supportsSpeed?: boolean;
}

/** A speaking agent, as a provider that designs voices may read it. */
export interface TTSSpeaker {
  name?: string;
  role?: string;
  persona?: string;
  voiceDesign?: VoiceDesign;
}

/**
 * TTS Model Configuration for API calls
 */
export interface TTSModelConfig {
  /** Recover one timed-out connection when synthesizing a resumable narration segment. */
  retryConnectTimeout?: boolean;
  providerId: TTSProviderId;
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  voice: string;
  /** Provider-local ordinary voices, resolved from stored server configuration. */
  voices?: ConfiguredTTSVoice[];
  speed?: number;
  format?: string;
  providerOptions?: Record<string, unknown>;
  /**
   * Who is speaking, for a provider that designs a voice from a description
   * when no voice of its own was chosen. The browser sends that description in
   * `providerOptions`; a server-side caller passes the speaker instead.
   */
  speaker?: TTSSpeaker;
  /**
   * Cancel the provider request(s) when this signal aborts. The agent runtime
   * threads the session cancel signal here so an in-flight synthesis fetch is
   * aborted within seconds of a cancel, instead of wedging the session until a
   * restart repairs it.
   */
  signal?: AbortSignal;
  /**
   * Server-side outbound address policy for this provider call. `true` marks a
   * client-supplied BYOK `baseUrl`: the request is pinned to the strict public
   * policy, so metadata, private, loopback and CGNAT targets are refused even
   * when the operator enabled local networks. When unset (a server-managed or
   * built-in default target) the adapter falls back to the process-wide
   * `ALLOW_LOCAL_NETWORKS` behavior.
   */
  publicOnly?: boolean;
  /**
   * `true` when the provider is server-configured: its endpoint is operator
   * configuration and may be on a local network without ALLOW_LOCAL_NETWORKS
   * (cloud metadata stays refused). Set by the server, never from request
   * input; an unmanaged provider's catalog default leaves it unset.
   */
  managed?: boolean;
}

// ============================================================================
// ASR (Automatic Speech Recognition) Types
// ============================================================================

/**
 * ASR Provider IDs
 *
 * Add new ASR providers here as union members.
 * Keep in sync with ASR_PROVIDERS registry in constants.ts
 */
export type BuiltInASRProviderId =
  | 'openai-whisper'
  | 'browser-native'
  | 'qwen-asr'
  | 'funasr-asr'
  | 'lemonade-asr'
  | 'azure-asr'
  | 'xiaomi-asr'
  | 'deepseek-asr'
  | 'lokutor-asr';

export type ASRProviderId = BuiltInASRProviderId | `custom-asr-${string}`;

/**
 * ASR Provider Configuration
 */
export interface ASRProviderConfig {
  id: ASRProviderId;
  name: string;
  requiresApiKey: boolean;
  defaultBaseUrl?: string;
  icon?: string;
  models: Array<{ id: string; name: string }>;
  defaultModelId: string;
  supportedLanguages: string[];
  supportedFormats: string[];
  /**
   * The request path under `defaultBaseUrl` the provider posts to, shown in
   * the settings request-URL hint. Omitted when there is no single fixed
   * path.
   */
  endpointPath?: string;
  /**
   * The maximum ASR chunk duration (seconds) for server-side material
   * extraction. Providers without a limit omit this and use the generic
   * default. A provider whose input cap is a base64-encoded payload (e.g.
   * Xiaomi MiMo's 10 MB input_audio limit) declares a lower bound here.
   */
  maxChunkSeconds?: number;
}

/**
 * ASR Model Configuration for API calls
 */
export interface ASRModelConfig {
  providerId: ASRProviderId;
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  language?: string;
  /**
   * Server-side outbound address policy (see {@link TTSModelConfig.publicOnly}).
   * A client-supplied BYOK `baseUrl` sets this so the strict public policy wins.
   */
  publicOnly?: boolean;
  /** Server-configured provider (see {@link TTSModelConfig.managed}). */
  managed?: boolean;
}

/** Returns true if the provider ID is a user-defined custom TTS provider. */
export function isCustomTTSProvider(id: string): boolean {
  return typeof id === 'string' && id.startsWith('custom-tts-');
}

/** Returns true if the provider ID is a user-defined custom ASR provider. */
export function isCustomASRProvider(id: string): boolean {
  return typeof id === 'string' && id.startsWith('custom-asr-');
}

/** A provider-local voice catalogue configured by the deployment. */
export interface ConfiguredTTSVoice {
  id: string;
  name: string;
  language?: string;
  gender?: 'male' | 'female' | 'neutral';
}

export interface AccountVoice extends ConfiguredTTSVoice {
  kind: 'system' | 'clone' | 'designed';
  /** A provider can restrict deletion further than the account or voice kind. */
  canDeleteRemote?: boolean;
}
