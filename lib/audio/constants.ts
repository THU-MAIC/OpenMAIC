/**
 * Audio Provider Constants
 *
 * Registry of all TTS and ASR providers with their metadata.
 * Separated from tts-providers.ts and asr-providers.ts to avoid importing
 * Node.js libraries (like sharp, buffer) in client components.
 *
 * This file is client-safe and can be imported in both client and server components.
 *
 * To add a new provider:
 * 1. Add the provider ID to TTSProviderId or ASRProviderId in types.ts
 * 2. Add provider configuration to TTS_PROVIDERS or ASR_PROVIDERS below
 * 3. Implement provider logic in tts-providers.ts or asr-providers.ts
 * 4. Add i18n translations in lib/i18n.ts
 *
 * Provider configuration should include:
 * - id: Unique identifier matching the type definition
 * - name: Display name for the provider
 * - requiresApiKey: Whether the provider needs an API key
 * - defaultBaseUrl: Default API endpoint (optional)
 * - icon: Path to provider icon (optional)
 * - models: Available model choices (empty array if no model concept)
 * - defaultModelId: Default model ID (empty string if no models)
 * - voices: Array of available voices (TTS only)
 * - supportedFormats: Audio formats supported by the provider
 * - speedRange: Min/max/default speed settings (TTS only)
 * - supportedLanguages: Languages supported by the provider (ASR only)
 */

import { OLIVE_API_BASE_URL } from '@/lib/config/olive';
import type {
  BuiltInTTSProviderId,
  TTSProviderId,
  TTSProviderConfig,
  TTSVoiceInfo,
  BuiltInASRProviderId,
  ASRProviderId,
  ASRProviderConfig,
} from './types';
import { isCustomTTSProvider } from './types';
import {
  getVoxCPMProfileIdFromVoiceId,
  VOXCPM_AUTO_VOICE,
  VOXCPM_AUTO_VOICE_ID,
  VOXCPM_TTS_PROVIDER_ID,
  VOXCPM_VLLM_MODEL_ID,
} from './voxcpm';

/**
 * Default supported languages for custom OpenAI-compatible ASR providers.
 * A practical subset of commonly used languages + auto-detect.
 */
export const CUSTOM_ASR_DEFAULT_LANGUAGES = [
  'auto',
  'zh',
  'en',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'ru',
  'ar',
  'pt',
  'it',
  'hi',
];

/**
 * The languages Lokutor speaks and transcribes (ISO 639-1). Chinese, Japanese
 * and Korean are not among them.
 */
const LOKUTOR_SPEECH_LANGUAGES = [
  'en',
  'es',
  'ca',
  'gl',
  'eu',
  'pt',
  'fr',
  'it',
  'de',
  'nl',
  'pl',
  'ro',
  'ru',
];

/** A Lokutor voice's `language`: every voice speaks all of them. */
const LOKUTOR_VOICE_LANGUAGES = LOKUTOR_SPEECH_LANGUAGES.join(', ');

/**
 * TTS Provider Registry
 *
 * Central registry for all TTS providers.
 * Keep in sync with TTSProviderId type definition.
 */
export const MINIMAX_TTS_MODELS = [
  { id: 'speech-2.8-hd', name: 'Speech 2.8 HD' },
  { id: 'speech-2.8-turbo', name: 'Speech 2.8 Turbo' },
  { id: 'speech-2.6-hd', name: 'Speech 2.6 HD' },
  { id: 'speech-2.6-turbo', name: 'Speech 2.6 Turbo' },
  { id: 'speech-02-hd', name: 'Speech 02 HD' },
  { id: 'speech-02-turbo', name: 'Speech 02 Turbo' },
] as const;

/** IDs issued by OpenMAIC for new MiniMax clones, independent of the display name. */
export const MINIMAX_CLONE_VOICE_PREFIX = 'openmaic-';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Default wire target for enrollment and synthesis; the server may override it. */
export const DEFAULT_QWEN_VOICE_CLONE_TARGET = 'cosyvoice-v3.5-plus';
/** Persisted clone group, not an upstream request model. Keep its saved value stable. */
export const QWEN_VOICE_CLONE_GROUP_ID = 'qwen3-tts-vc-2026-01-22';

/** Persisted clone groups name a server-resolved model, not an upstream model ID. */
export function isVoiceCloneGroupId(providerId: string, modelId?: string): boolean {
  return providerId === 'qwen-tts' && modelId === QWEN_VOICE_CLONE_GROUP_ID;
}

export function isQwenVoiceCloneModel(modelId?: string, configuredModelId?: string): boolean {
  return (
    !!modelId &&
    (/-tts-vc(?:-|$)/iu.test(modelId) ||
      modelId.startsWith('cosyvoice-') ||
      (!!configuredModelId && modelId === configuredModelId))
  );
}

/** Provider-issued clone IDs carry the enrollment target as their prefix. */
export function qwenVoiceMatchesTargetModel(voiceId: string, targetModel: string): boolean {
  return voiceId.trim().startsWith(`${targetModel}-`);
}

/**
 * Whether a saved clone must be enrolled again for `targetModel`. Only a
 * CosyVoice target binds its clone IDs, so other targets never reject one.
 * The server's check and the settings' markers both use this rule.
 */
export function qwenVoiceNeedsReclone(voiceId: string, targetModel: string): boolean {
  return targetModel.startsWith('cosyvoice-') && !qwenVoiceMatchesTargetModel(voiceId, targetModel);
}

/** Built-in and explicitly configured Qwen catalogue voices never use the clone model. */
export function isQwenCatalogVoice(
  voiceId?: string,
  configuredVoices?: readonly { id: string }[],
): boolean {
  return (
    !!voiceId &&
    (configuredVoices?.some((voice) => voice.id === voiceId) ||
      TTS_PROVIDERS['qwen-tts'].voices.some((voice) => voice.id === voiceId))
  );
}

/** A non-catalog Qwen voice ID is an enrolled clone; local profile storage is not authoritative. */
export function isQwenCloneVoice(
  voiceId?: string,
  configuredVoices?: readonly { id: string }[],
): boolean {
  return !!voiceId && !isQwenCatalogVoice(voiceId, configuredVoices);
}

/**
 * Enforce the client-side half of the model-follows-voice invariant. The server
 * maps the VC sentinel to its operator-resolved model and applies model pins.
 */
export function resolveTTSModelForVoice(
  providerId: TTSProviderId,
  voiceId: string,
  requestedModelId?: string,
  configuredVoices?: readonly { id: string }[],
): string | undefined {
  if (providerId !== 'qwen-tts') return requestedModelId;
  if (isQwenCloneVoice(voiceId, configuredVoices)) return QWEN_VOICE_CLONE_GROUP_ID;
  return requestedModelId && !isQwenVoiceCloneModel(requestedModelId)
    ? requestedModelId
    : TTS_PROVIDERS['qwen-tts'].defaultModelId;
}

/** Provider-hosted clones can be used by ID without a browser-local profile. */
export function isProviderCloneVoice(
  providerId: string,
  voiceId: string,
  configuredVoices?: readonly { id: string }[],
): boolean {
  if (providerId === 'qwen-tts') return isQwenCloneVoice(voiceId, configuredVoices);
  return (
    providerId === 'minimax-tts' &&
    voiceId.startsWith(MINIMAX_CLONE_VOICE_PREFIX) &&
    UUID_V4.test(voiceId.slice(MINIMAX_CLONE_VOICE_PREFIX.length))
  );
}

/** Replacement catalogues restrict presets while retaining provider-specific user voices. */
export function voiceAllowedByConfiguredCatalogue(
  providerId: string,
  voiceId: string,
  configuredVoices?: readonly { id: string }[],
): boolean {
  return (
    !configuredVoices ||
    configuredVoices.some((voice) => voice.id === voiceId) ||
    isProviderCloneVoice(providerId, voiceId, configuredVoices) ||
    (providerId === VOXCPM_TTS_PROVIDER_ID && !!getVoxCPMProfileIdFromVoiceId(voiceId))
  );
}

/**
 * Whether a model can speak a voice: a catalogue voice that lists compatible
 * models only on those; any other voice (no such list, a clone, a user voice)
 * on any model. Without a model the provider's default model is meant.
 */
export function voiceServesModel(
  providerId: string,
  voiceId: string,
  modelId?: string,
  configuredVoices?: readonly { id: string }[],
): boolean {
  // Explicit provider-local entries take precedence over static vendor metadata.
  if (configuredVoices?.some((voice) => voice.id === voiceId)) return true;
  const provider = TTS_PROVIDERS[providerId as BuiltInTTSProviderId];
  const voice = provider?.voices.find((entry) => entry.id === voiceId);
  if (!voice?.compatibleModels) return true;
  const model = modelId || provider.defaultModelId;
  return !!model && voice.compatibleModels.includes(model);
}

export const TTS_PROVIDERS: Record<BuiltInTTSProviderId, TTSProviderConfig> = {
  'openai-tts': {
    id: 'openai-tts',
    name: 'OpenAI-compatible TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    endpointPath: '/audio/speech',
    icon: '/logos/openai.svg',
    // OpenAI retires its /audio/speech models on 2027-01-06 (#2502). The
    // provider stays as the adapter for OpenAI-compatible endpoints, whose
    // models the deployment declares. An endpoint referenced without a model
    // keeps receiving the model it always received.
    models: [],
    defaultModelId: '',
    fallbackModelId: 'gpt-4o-mini-tts',
    voices: [
      {
        id: 'alloy',
        name: 'Alloy',
        language: 'en',
        gender: 'neutral',
        description: 'voiceAlloy',
      },
      {
        id: 'ash',
        name: 'Ash',
        language: 'en',
        gender: 'neutral',
        description: 'voiceAsh',
      },
      {
        id: 'ballad',
        name: 'Ballad',
        language: 'en',
        gender: 'neutral',
        description: 'voiceBallad',
      },
      {
        id: 'coral',
        name: 'Coral',
        language: 'en',
        gender: 'neutral',
        description: 'voiceCoral',
      },
      {
        id: 'echo',
        name: 'Echo',
        language: 'en',
        gender: 'male',
        description: 'voiceEcho',
      },
      {
        id: 'fable',
        name: 'Fable',
        language: 'en',
        gender: 'neutral',
        description: 'voiceFable',
      },
      {
        id: 'nova',
        name: 'Nova',
        language: 'en',
        gender: 'female',
        description: 'voiceNova',
      },
      {
        id: 'onyx',
        name: 'Onyx',
        language: 'en',
        gender: 'male',
        description: 'voiceOnyx',
      },
      {
        id: 'sage',
        name: 'Sage',
        language: 'en',
        gender: 'neutral',
        description: 'voiceSage',
      },
      {
        id: 'shimmer',
        name: 'Shimmer',
        language: 'en',
        gender: 'female',
        description: 'voiceShimmer',
      },
      {
        id: 'verse',
        name: 'Verse',
        language: 'en',
        gender: 'neutral',
        description: 'voiceVerse',
      },
    ],
    supportedFormats: ['mp3', 'opus', 'aac', 'flac'],
    speedRange: { min: 0.25, max: 4.0, default: 1.0 },
  },

  'azure-tts': {
    id: 'azure-tts',
    name: 'Azure TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://{region}.tts.speech.microsoft.com',
    endpointPath: '/cognitiveservices/v1',
    icon: '/logos/azure.svg',
    models: [],
    defaultModelId: '',
    voices: [
      {
        id: 'zh-CN-XiaoxiaoNeural',
        name: '晓晓 (女)',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh-CN-YunxiNeural',
        name: '云希 (男)',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'zh-CN-XiaoyiNeural',
        name: '晓伊 (女)',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh-CN-YunjianNeural',
        name: '云健 (男)',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'en-US-JennyNeural',
        name: 'Jenny',
        language: 'en-US',
        gender: 'female',
      },
      { id: 'en-US-GuyNeural', name: 'Guy', language: 'en-US', gender: 'male' },
    ],
    supportedFormats: ['mp3', 'wav', 'ogg'],
    speedRange: { min: 0.5, max: 2.0, default: 1.0 },
  },

  'glm-tts': {
    id: 'glm-tts',
    name: 'GLM TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    endpointPath: '/audio/speech',
    icon: '/logos/glm.svg',
    models: [{ id: 'glm-tts', name: 'GLM TTS' }],
    defaultModelId: 'glm-tts',
    voices: [
      {
        id: 'tongtong',
        name: '彤彤',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceTongtong',
      },
      {
        id: 'chuichui',
        name: '锤锤',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceChuichui',
      },
      {
        id: 'xiaochen',
        name: '小陈',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceXiaochen',
      },
      {
        id: 'jam',
        name: 'Jam',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceJam',
      },
      {
        id: 'kazi',
        name: 'Kazi',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceKazi',
      },
      {
        id: 'douji',
        name: '豆几',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceDouji',
      },
      {
        id: 'luodo',
        name: '罗多',
        language: 'zh',
        gender: 'neutral',
        description: 'glmVoiceLuodo',
      },
    ],
    supportedFormats: ['mp3', 'wav'],
    speedRange: { min: 0.5, max: 2.0, default: 1.0 },
  },

  'qwen-tts': {
    id: 'qwen-tts',
    name: 'Qwen TTS (阿里云百炼)',
    requiresApiKey: true,
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    endpointPath: '/services/aigc/multimodal-generation/generation',
    icon: '/logos/bailian.svg',
    // Paid showcase presets: never offered to the agent even when this provider
    // is configured (explicit mechanism, not "no env so absent"). A clone
    // registered this session through the registration adapter stays bindable;
    // only the preset list is excluded from the agent catalog.
    excludeFromAgentVoiceCatalog: true,
    models: [
      { id: 'qwen3-tts-flash', name: 'Qwen3 TTS Flash' },
      { id: QWEN_VOICE_CLONE_GROUP_ID, name: 'CosyVoice Voice Clone' },
    ],
    defaultModelId: 'qwen3-tts-flash',
    voices: [
      // Standard Mandarin voices
      {
        id: 'Cherry',
        name: '芊悦 (Cherry)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceCherry',
      },
      {
        id: 'Serena',
        name: '苏瑶 (Serena)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceSerena',
      },
      {
        id: 'Ethan',
        name: '晨煦 (Ethan)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceEthan',
      },
      {
        id: 'Chelsie',
        name: '千雪 (Chelsie)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceChelsie',
      },
      {
        id: 'Momo',
        name: '茉兔 (Momo)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceMomo',
      },
      {
        id: 'Vivian',
        name: '十三 (Vivian)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceVivian',
      },
      {
        id: 'Moon',
        name: '月白 (Moon)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceMoon',
      },
      {
        id: 'Maia',
        name: '四月 (Maia)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceMaia',
      },
      {
        id: 'Kai',
        name: '凯 (Kai)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceKai',
      },
      {
        id: 'Nofish',
        name: '不吃鱼 (Nofish)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceNofish',
      },
      {
        id: 'Bella',
        name: '萌宝 (Bella)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceBella',
      },
      {
        id: 'Jennifer',
        name: '詹妮弗 (Jennifer)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceJennifer',
      },
      {
        id: 'Ryan',
        name: '甜茶 (Ryan)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceRyan',
      },
      {
        id: 'Katerina',
        name: '卡捷琳娜 (Katerina)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceKaterina',
      },
      {
        id: 'Aiden',
        name: '艾登 (Aiden)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceAiden',
      },
      {
        id: 'Eldric Sage',
        name: '沧明子 (Eldric Sage)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceEldricSage',
      },
      {
        id: 'Mia',
        name: '乖小妹 (Mia)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceMia',
      },
      {
        id: 'Mochi',
        name: '沙小弥 (Mochi)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceMochi',
      },
      {
        id: 'Bellona',
        name: '燕铮莺 (Bellona)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceBellona',
      },
      {
        id: 'Vincent',
        name: '田叔 (Vincent)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceVincent',
      },
      {
        id: 'Bunny',
        name: '萌小姬 (Bunny)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceBunny',
      },
      {
        id: 'Neil',
        name: '阿闻 (Neil)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceNeil',
      },
      {
        id: 'Elias',
        name: '墨讲师 (Elias)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceElias',
      },
      {
        id: 'Arthur',
        name: '徐大爷 (Arthur)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceArthur',
      },
      {
        id: 'Nini',
        name: '邻家妹妹 (Nini)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceNini',
      },
      {
        id: 'Ebona',
        name: '诡婆婆 (Ebona)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceEbona',
      },
      {
        id: 'Seren',
        name: '小婉 (Seren)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceSeren',
      },
      {
        id: 'Pip',
        name: '顽屁小孩 (Pip)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoicePip',
      },
      {
        id: 'Stella',
        name: '少女阿月 (Stella)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceStella',
      },
      // International voices
      {
        id: 'Bodega',
        name: '博德加 (Bodega)',
        language: 'es',
        gender: 'male',
        description: 'qwenVoiceBodega',
      },
      {
        id: 'Sonrisa',
        name: '索尼莎 (Sonrisa)',
        language: 'es',
        gender: 'female',
        description: 'qwenVoiceSonrisa',
      },
      {
        id: 'Alek',
        name: '阿列克 (Alek)',
        language: 'ru',
        gender: 'male',
        description: 'qwenVoiceAlek',
      },
      {
        id: 'Dolce',
        name: '多尔切 (Dolce)',
        language: 'it',
        gender: 'male',
        description: 'qwenVoiceDolce',
      },
      {
        id: 'Sohee',
        name: '素熙 (Sohee)',
        language: 'ko',
        gender: 'female',
        description: 'qwenVoiceSohee',
      },
      {
        id: 'Ono Anna',
        name: '小野杏 (Ono Anna)',
        language: 'ja',
        gender: 'female',
        description: 'qwenVoiceOnoAnna',
      },
      {
        id: 'Lenn',
        name: '莱恩 (Lenn)',
        language: 'de',
        gender: 'male',
        description: 'qwenVoiceLenn',
      },
      {
        id: 'Emilien',
        name: '埃米尔安 (Emilien)',
        language: 'fr',
        gender: 'male',
        description: 'qwenVoiceEmilien',
      },
      {
        id: 'Andre',
        name: '安德雷 (Andre)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceAndre',
      },
      {
        id: 'Radio Gol',
        name: '拉迪奥·戈尔 (Radio Gol)',
        language: 'pt',
        gender: 'male',
        description: 'qwenVoiceRadioGol',
      },
      // Dialect voices
      {
        id: 'Jada',
        name: '上海-阿珍 (Jada)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceJada',
      },
      {
        id: 'Dylan',
        name: '北京-晓东 (Dylan)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceDylan',
      },
      {
        id: 'Li',
        name: '南京-老李 (Li)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceLi',
      },
      {
        id: 'Marcus',
        name: '陕西-秦川 (Marcus)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceMarcus',
      },
      {
        id: 'Roy',
        name: '闽南-阿杰 (Roy)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceRoy',
      },
      {
        id: 'Peter',
        name: '天津-李彼得 (Peter)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoicePeter',
      },
      {
        id: 'Sunny',
        name: '四川-晴儿 (Sunny)',
        language: 'zh-CN',
        gender: 'female',
        description: 'qwenVoiceSunny',
      },
      {
        id: 'Eric',
        name: '四川-程川 (Eric)',
        language: 'zh-CN',
        gender: 'male',
        description: 'qwenVoiceEric',
      },
      {
        id: 'Rocky',
        name: '粤语-阿强 (Rocky)',
        language: 'zh-HK',
        gender: 'male',
        description: 'qwenVoiceRocky',
      },
      {
        id: 'Kiki',
        name: '粤语-阿清 (Kiki)',
        language: 'zh-HK',
        gender: 'female',
        description: 'qwenVoiceKiki',
      },
    ],
    supportedFormats: ['mp3', 'wav', 'pcm'],
  },

  'minimax-tts': {
    id: 'minimax-tts',
    name: 'MiniMax TTS',
    requiresApiKey: true,
    supportsAccountVoices: true,
    defaultBaseUrl: 'https://api.minimaxi.com',
    icon: '/logos/minimax.svg',
    models: MINIMAX_TTS_MODELS.map((m) => ({ id: m.id, name: m.name })),
    defaultModelId: 'speech-2.8-hd',
    voices: [
      // 中文常用
      {
        id: 'female-yujie',
        name: '御姐音色',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'male-qn-jingying',
        name: '精英青年',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'female-shaonv',
        name: '少女音色',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'Chinese (Mandarin)_Gentleman',
        name: '温润男声',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'Chinese (Mandarin)_News_Anchor',
        name: '新闻女声',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'Chinese (Mandarin)_Warm_Girl',
        name: '温暖少女',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'Chinese (Mandarin)_Radio_Host',
        name: '电台男主播',
        language: 'zh-CN',
        gender: 'male',
      },
      // 英文
      {
        id: 'English_Trustworthy_Man',
        name: 'Trustworthy Man',
        language: 'en-US',
        gender: 'male',
      },
      {
        id: 'English_Graceful_Lady',
        name: 'Graceful Lady',
        language: 'en-US',
        gender: 'female',
      },
      {
        id: 'English_expressive_narrator',
        name: 'Expressive Narrator',
        language: 'en-US',
        gender: 'neutral',
      },
    ],
    supportedFormats: ['mp3', 'wav', 'flac', 'pcm'],
    speedRange: {
      min: 0.5,
      max: 2.0,
      default: 1.0,
    },
  },

  'xiaomi-tts': {
    id: 'xiaomi-tts',
    name: 'Xiaomi MiMo TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    endpointPath: '/chat/completions',
    icon: '/logos/xiaomi.svg',
    models: [{ id: 'mimo-v2.5-tts', name: 'MiMo V2.5 TTS' }],
    defaultModelId: 'mimo-v2.5-tts',
    voices: [
      { id: 'mimo_default', name: 'MiMo 默认', language: 'zh-CN', gender: 'neutral' },
      { id: '冰糖', name: '冰糖', language: 'zh-CN', gender: 'female' },
      { id: '茉莉', name: '茉莉', language: 'zh-CN', gender: 'female' },
      { id: '苏打', name: '苏打', language: 'zh-CN', gender: 'male' },
      { id: '白桦', name: '白桦', language: 'zh-CN', gender: 'male' },
      { id: 'Mia', name: 'Mia', language: 'en-US', gender: 'female' },
      { id: 'Chloe', name: 'Chloe', language: 'en-US', gender: 'female' },
      { id: 'Milo', name: 'Milo', language: 'en-US', gender: 'male' },
      { id: 'Dean', name: 'Dean', language: 'en-US', gender: 'male' },
    ],
    supportedFormats: ['wav'],
    speedRange: {
      min: 0.5,
      max: 2.0,
      default: 1.0,
    },
  },

  'deepseek-tts': {
    id: 'deepseek-tts',
    name: 'DeepSeek TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    endpointPath: '/tools/tts',
    icon: '/logos/deepseek.svg',
    // The speech API has no model parameter.
    models: [],
    defaultModelId: '',
    // Both voices read every supported language; the language is detected
    // from the text.
    voices: [
      { id: 'stella', name: 'Stella', language: 'zh-CN', gender: 'female' },
      { id: 'tide', name: 'Tide', language: 'zh-CN', gender: 'male' },
    ],
    supportedFormats: ['wav'],
    // The full-text API has no speed control.
    supportsSpeed: false,
  },

  'lokutor-tts': {
    id: 'lokutor-tts',
    name: 'Lokutor TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.lokutor.com/v1',
    // OpenAI-compatible: served by the same request code as `openai-tts`.
    endpointPath: '/audio/speech',
    // The API accepts any model string; there is one model.
    models: [{ id: 'tts-1', name: 'Lokutor TTS' }],
    defaultModelId: 'tts-1',
    // Every voice speaks every language in LOKUTOR_SPEECH_LANGUAGES (no
    // Chinese, Japanese or Korean).
    voices: [
      { id: 'F1', name: 'Claire', language: LOKUTOR_VOICE_LANGUAGES, gender: 'female' },
      { id: 'F2', name: 'Sophie', language: LOKUTOR_VOICE_LANGUAGES, gender: 'female' },
      { id: 'F3', name: 'Emma', language: LOKUTOR_VOICE_LANGUAGES, gender: 'female' },
      { id: 'F4', name: 'Maria', language: LOKUTOR_VOICE_LANGUAGES, gender: 'female' },
      { id: 'F5', name: 'Isabella', language: LOKUTOR_VOICE_LANGUAGES, gender: 'female' },
      { id: 'M1', name: 'James', language: LOKUTOR_VOICE_LANGUAGES, gender: 'male' },
      { id: 'M2', name: 'Oliver', language: LOKUTOR_VOICE_LANGUAGES, gender: 'male' },
      { id: 'M3', name: 'Lucas', language: LOKUTOR_VOICE_LANGUAGES, gender: 'male' },
      { id: 'M4', name: 'Ethan', language: LOKUTOR_VOICE_LANGUAGES, gender: 'male' },
      { id: 'M5', name: 'Noah', language: LOKUTOR_VOICE_LANGUAGES, gender: 'male' },
    ],
    supportedFormats: ['mp3', 'opus', 'wav', 'pcm'],
    // Lokutor accepts speed, but its current voice model speaks at its own pace.
    supportsSpeed: false,
  },

  'olive-tts': {
    id: 'olive-tts',
    name: 'Olive',
    requiresApiKey: true,
    defaultBaseUrl: OLIVE_API_BASE_URL,
    endpointPath: '/audio/speech',
    icon: '/logos/olive.svg',
    models: [{ id: 'olive-tts', name: 'Olive Speech' }],
    defaultModelId: 'olive-tts',
    voices: [
      { id: 'teacher', name: '老师 (Teacher)', language: 'zh-CN' },
      { id: 'lively', name: '活泼 (Lively)', language: 'zh-CN' },
      { id: 'broadcast', name: '播报 (Broadcast)', language: 'zh-CN' },
      { id: 'history', name: '历史 (History)', language: 'zh-CN' },
    ],
    supportedFormats: ['mp3', 'wav'],
    supportsSpeed: false,
  },

  'voxcpm-tts': {
    id: VOXCPM_TTS_PROVIDER_ID,
    name: 'VoxCPM2',
    requiresApiKey: false,
    defaultBaseUrl: 'http://127.0.0.1:8000',
    icon: '/logos/voxcpm-icon.png',
    models: [{ id: VOXCPM_VLLM_MODEL_ID, name: 'VoxCPM2' }],
    defaultModelId: VOXCPM_VLLM_MODEL_ID,
    voices: [VOXCPM_AUTO_VOICE],
    supportedFormats: ['mp3', 'wav'],
    speedRange: {
      min: 0.5,
      max: 2.0,
      default: 1.0,
    },
  },

  'doubao-tts': {
    id: 'doubao-tts',
    name: '豆包 TTS 2.0（火山引擎）',
    requiresApiKey: true,
    scopeVoiceRejectionsToSettings: true,
    defaultBaseUrl: 'https://openspeech.bytedance.com/api/v3/tts',
    endpointPath: '/unidirectional',
    icon: '/logos/doubao.svg',
    models: [],
    // Resource used by the native synthesis adapter when the host selects this provider.
    defaultModelId: 'seed-tts-2.0',
    voices: [
      { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0', language: 'zh-CN', gender: 'female' },
      {
        id: 'zh_female_xiaohe_uranus_bigtts',
        name: '小何 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_male_m191_uranus_bigtts',
        name: '云舟 2.0',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'zh_male_taocheng_uranus_bigtts',
        name: '小天 2.0',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'zh_male_liufei_uranus_bigtts',
        name: '刘飞 2.0',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'zh_female_qingxinnvsheng_uranus_bigtts',
        name: '清新女声 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_female_cancan_uranus_bigtts',
        name: '知性灿灿 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_female_shuangkuaisisi_uranus_bigtts',
        name: '爽快思思 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_female_tianmeixiaoyuan_uranus_bigtts',
        name: '甜美小源 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_female_linjianvhai_uranus_bigtts',
        name: '邻家女孩 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_male_shaonianzixin_uranus_bigtts',
        name: '少年梓辛 2.0',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'zh_male_ruyayichen_uranus_bigtts',
        name: '儒雅逸辰 2.0',
        language: 'zh-CN',
        gender: 'male',
      },
      {
        id: 'zh_female_yingyujiaoxue_uranus_bigtts',
        name: 'Tina老师 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      {
        id: 'zh_female_kefunvsheng_uranus_bigtts',
        name: '暖阳女声 2.0',
        language: 'zh-CN',
        gender: 'female',
      },
      { id: 'en_male_tim_uranus_bigtts', name: 'Tim', language: 'en-US', gender: 'male' },
      { id: 'en_female_dacey_uranus_bigtts', name: 'Dacey', language: 'en-US', gender: 'female' },
      {
        id: 'en_female_stokie_uranus_bigtts',
        name: 'Stokie',
        language: 'en-US',
        gender: 'female',
      },
    ],
    supportedFormats: ['mp3'],
    speedRange: { min: 0.5, max: 2.0, default: 1.0 },
  },
  'elevenlabs-tts': {
    id: 'elevenlabs-tts',
    name: 'ElevenLabs TTS',
    requiresApiKey: true,
    supportsAccountVoices: true,
    accountVoiceCatalogueComplete: true,
    configuredCatalogueExcludesSavedVoices: true,
    allowUnverifiedDeploymentRosterVoices: true,
    scopeVoiceRejectionsToSettings: true,
    defaultBaseUrl: 'https://api.elevenlabs.io/v1',
    endpointPath: '/text-to-speech',
    icon: '/logos/elevenlabs.svg',
    models: [
      { id: 'eleven_multilingual_v2', name: 'Multilingual v2' },
      { id: 'eleven_flash_v2_5', name: 'Flash v2.5' },
      { id: 'eleven_flash_v2', name: 'Flash v2' },
    ],
    defaultModelId: 'eleven_multilingual_v2',
    // Also available when the active service cannot list a personal voice catalogue.
    voices: [
      {
        id: 'EXAVITQu4vr4xnSDxMaL',
        name: 'Sarah',
        language: 'en-US',
        gender: 'female',
        description: 'Confident and warm professional voice for clear narration',
      },
      {
        id: 'Xb7hH8MSUJpSbSDYk0k2',
        name: 'Alice',
        language: 'en-GB',
        gender: 'female',
        description: 'Clear and engaging British educator voice for e-learning',
      },
      {
        id: 'XrExE9yKIg1WjnnlVkGX',
        name: 'Matilda',
        language: 'en-US',
        gender: 'female',
        description: 'Knowledgeable and upbeat voice suited for lectures',
      },
      {
        id: 'CwhRBWXzGAHq8TQ4Fs17',
        name: 'Roger',
        language: 'en-US',
        gender: 'male',
        description: 'Laid-back but resonant male voice for friendly lessons',
      },
      {
        id: 'cjVigY5qzO86Huf0OWal',
        name: 'Eric',
        language: 'en-US',
        gender: 'male',
        description: 'Smooth and trustworthy voice for polished classroom audio',
      },
      {
        id: 'onwK4e9ZLuTAKqWW03F9',
        name: 'Daniel',
        language: 'en-GB',
        gender: 'male',
        description: 'Steady British broadcaster voice for formal explanations',
      },
      {
        id: 'SAz9YHcvj6GT2YYXdXww',
        name: 'River',
        language: 'en-US',
        gender: 'neutral',
        description: 'Relaxed and informative neutral voice for general narration',
      },
    ],
    supportedFormats: ['mp3', 'opus', 'pcm', 'wav', 'ulaw', 'alaw'],
    speedRange: { min: 0.7, max: 1.2, default: 1.0 },
  },

  'google-tts': {
    id: 'google-tts',
    name: 'Google Gemini TTS',
    requiresApiKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    endpointPath: '/interactions',
    icon: '/logos/gemini.svg',
    models: [
      { id: 'gemini-3.8-flash-lite-tts', name: 'Gemini 3.8 Flash-Lite TTS' },
      { id: 'gemini-3.8-flash-tts', name: 'Gemini 3.8 Flash TTS' },
      { id: 'gemini-3.1-flash-tts-preview', name: 'Gemini 3.1 Flash TTS Preview' },
      { id: 'gemini-2.5-flash-preview-tts', name: 'Gemini 2.5 Flash Preview TTS' },
      { id: 'gemini-2.5-pro-preview-tts', name: 'Gemini 2.5 Pro Preview TTS' },
    ],
    defaultModelId: 'gemini-3.8-flash-lite-tts',
    // Prebuilt Gemini TTS voices (https://ai.google.dev/gemini-api/docs/speech-generation)
    voices: [
      { id: 'Zephyr', name: 'Zephyr', language: 'en-US', gender: 'neutral', description: 'Bright' },
      { id: 'Puck', name: 'Puck', language: 'en-US', gender: 'neutral', description: 'Upbeat' },
      {
        id: 'Charon',
        name: 'Charon',
        language: 'en-US',
        gender: 'neutral',
        description: 'Informative',
      },
      { id: 'Kore', name: 'Kore', language: 'en-US', gender: 'neutral', description: 'Firm' },
      {
        id: 'Fenrir',
        name: 'Fenrir',
        language: 'en-US',
        gender: 'neutral',
        description: 'Excitable',
      },
      { id: 'Leda', name: 'Leda', language: 'en-US', gender: 'neutral', description: 'Youthful' },
      { id: 'Orus', name: 'Orus', language: 'en-US', gender: 'neutral', description: 'Firm' },
      { id: 'Aoede', name: 'Aoede', language: 'en-US', gender: 'neutral', description: 'Breezy' },
      {
        id: 'Callirrhoe',
        name: 'Callirrhoe',
        language: 'en-US',
        gender: 'neutral',
        description: 'Easy-going',
      },
      {
        id: 'Autonoe',
        name: 'Autonoe',
        language: 'en-US',
        gender: 'neutral',
        description: 'Bright',
      },
      {
        id: 'Enceladus',
        name: 'Enceladus',
        language: 'en-US',
        gender: 'neutral',
        description: 'Breathy',
      },
      {
        id: 'Iapetus',
        name: 'Iapetus',
        language: 'en-US',
        gender: 'neutral',
        description: 'Clear',
      },
      {
        id: 'Umbriel',
        name: 'Umbriel',
        language: 'en-US',
        gender: 'neutral',
        description: 'Easy-going',
      },
      {
        id: 'Algieba',
        name: 'Algieba',
        language: 'en-US',
        gender: 'neutral',
        description: 'Smooth',
      },
      {
        id: 'Despina',
        name: 'Despina',
        language: 'en-US',
        gender: 'neutral',
        description: 'Smooth',
      },
      {
        id: 'Erinome',
        name: 'Erinome',
        language: 'en-US',
        gender: 'neutral',
        description: 'Clear',
      },
      {
        id: 'Algenib',
        name: 'Algenib',
        language: 'en-US',
        gender: 'neutral',
        description: 'Gravelly',
      },
      {
        id: 'Rasalgethi',
        name: 'Rasalgethi',
        language: 'en-US',
        gender: 'neutral',
        description: 'Informative',
      },
      {
        id: 'Laomedeia',
        name: 'Laomedeia',
        language: 'en-US',
        gender: 'neutral',
        description: 'Upbeat',
      },
      {
        id: 'Achernar',
        name: 'Achernar',
        language: 'en-US',
        gender: 'neutral',
        description: 'Soft',
      },
      {
        id: 'Alnilam',
        name: 'Alnilam',
        language: 'en-US',
        gender: 'neutral',
        description: 'Firm',
      },
      {
        id: 'Schedar',
        name: 'Schedar',
        language: 'en-US',
        gender: 'neutral',
        description: 'Even',
      },
      {
        id: 'Gacrux',
        name: 'Gacrux',
        language: 'en-US',
        gender: 'neutral',
        description: 'Mature',
      },
      {
        id: 'Pulcherrima',
        name: 'Pulcherrima',
        language: 'en-US',
        gender: 'neutral',
        description: 'Forward',
      },
      {
        id: 'Achird',
        name: 'Achird',
        language: 'en-US',
        gender: 'neutral',
        description: 'Friendly',
      },
      {
        id: 'Zubenelgenubi',
        name: 'Zubenelgenubi',
        language: 'en-US',
        gender: 'neutral',
        description: 'Casual',
      },
      {
        id: 'Vindemiatrix',
        name: 'Vindemiatrix',
        language: 'en-US',
        gender: 'neutral',
        description: 'Gentle',
      },
      {
        id: 'Sadachbia',
        name: 'Sadachbia',
        language: 'en-US',
        gender: 'neutral',
        description: 'Lively',
      },
      {
        id: 'Sadaltager',
        name: 'Sadaltager',
        language: 'en-US',
        gender: 'neutral',
        description: 'Knowledgeable',
      },
      {
        id: 'Sulafat',
        name: 'Sulafat',
        language: 'en-US',
        gender: 'neutral',
        description: 'Warm',
      },
    ],
    supportedFormats: ['wav'],
    supportsSpeed: false,
  },

  'browser-native-tts': {
    id: 'browser-native-tts',
    name: '浏览器原生 (Web Speech API)',
    requiresApiKey: false,
    icon: '/logos/browser.svg',
    models: [],
    defaultModelId: '',
    voices: [
      // Note: Actual voices are determined by the browser and OS
      // These are placeholder - real voices are fetched dynamically via speechSynthesis.getVoices()
      { id: 'default', name: '默认', language: 'zh-CN', gender: 'neutral' },
    ],
    supportedFormats: ['browser'], // Browser native audio
    speedRange: { min: 0.1, max: 10.0, default: 1.0 },
  },

  'lemonade-tts': {
    id: 'lemonade-tts',
    name: 'Lemonade TTS',
    requiresApiKey: false,
    defaultBaseUrl: 'http://localhost:13305/v1',
    endpointPath: '/audio/speech',
    icon: '/logos/lemonade.svg',
    models: [{ id: 'kokoro-v1', name: 'Kokoro v1' }],
    defaultModelId: 'kokoro-v1',
    voices: [
      // American English — female
      { id: 'af_alloy', name: 'Alloy', language: 'en-US', gender: 'female' },
      { id: 'af_aoede', name: 'Aoede', language: 'en-US', gender: 'female' },
      { id: 'af_bella', name: 'Bella', language: 'en-US', gender: 'female' },
      { id: 'af_heart', name: 'Heart', language: 'en-US', gender: 'female' },
      { id: 'af_jessica', name: 'Jessica', language: 'en-US', gender: 'female' },
      { id: 'af_kore', name: 'Kore', language: 'en-US', gender: 'female' },
      { id: 'af_nicole', name: 'Nicole', language: 'en-US', gender: 'female' },
      { id: 'af_nova', name: 'Nova', language: 'en-US', gender: 'female' },
      { id: 'af_river', name: 'River', language: 'en-US', gender: 'female' },
      { id: 'af_sarah', name: 'Sarah', language: 'en-US', gender: 'female' },
      { id: 'af_sky', name: 'Sky', language: 'en-US', gender: 'female' },
      // American English — male
      { id: 'am_adam', name: 'Adam', language: 'en-US', gender: 'male' },
      { id: 'am_echo', name: 'Echo', language: 'en-US', gender: 'male' },
      { id: 'am_eric', name: 'Eric', language: 'en-US', gender: 'male' },
      { id: 'am_fenrir', name: 'Fenrir', language: 'en-US', gender: 'male' },
      { id: 'am_liam', name: 'Liam', language: 'en-US', gender: 'male' },
      { id: 'am_michael', name: 'Michael', language: 'en-US', gender: 'male' },
      { id: 'am_onyx', name: 'Onyx', language: 'en-US', gender: 'male' },
      { id: 'am_puck', name: 'Puck', language: 'en-US', gender: 'male' },
      // British English — female
      { id: 'bf_alice', name: 'Alice', language: 'en-GB', gender: 'female' },
      { id: 'bf_emma', name: 'Emma', language: 'en-GB', gender: 'female' },
      { id: 'bf_isabella', name: 'Isabella', language: 'en-GB', gender: 'female' },
      { id: 'bf_lily', name: 'Lily', language: 'en-GB', gender: 'female' },
      // British English — male
      { id: 'bm_daniel', name: 'Daniel', language: 'en-GB', gender: 'male' },
      { id: 'bm_fable', name: 'Fable', language: 'en-GB', gender: 'male' },
      { id: 'bm_george', name: 'George', language: 'en-GB', gender: 'male' },
      { id: 'bm_lewis', name: 'Lewis', language: 'en-GB', gender: 'male' },
      // Mandarin Chinese — female
      { id: 'zf_xiaobei', name: '晓贝', language: 'zh-CN', gender: 'female' },
      { id: 'zf_xiaoni', name: '晓妮', language: 'zh-CN', gender: 'female' },
      { id: 'zf_xiaoxiao', name: '晓晓', language: 'zh-CN', gender: 'female' },
      { id: 'zf_xiaoyi', name: '晓伊', language: 'zh-CN', gender: 'female' },
      // Mandarin Chinese — male
      { id: 'zm_yunjian', name: '云健', language: 'zh-CN', gender: 'male' },
      { id: 'zm_yunxi', name: '云希', language: 'zh-CN', gender: 'male' },
      { id: 'zm_yunxia', name: '云夏', language: 'zh-CN', gender: 'male' },
      { id: 'zm_yunyang', name: '云扬', language: 'zh-CN', gender: 'male' },
      // Japanese — female
      { id: 'jf_alpha', name: 'Alpha', language: 'ja-JP', gender: 'female' },
      { id: 'jf_gongitsune', name: 'Gongitsune', language: 'ja-JP', gender: 'female' },
      { id: 'jf_nezumi', name: 'Nezumi', language: 'ja-JP', gender: 'female' },
      { id: 'jf_tebukuro', name: 'Tebukuro', language: 'ja-JP', gender: 'female' },
      // Japanese — male
      { id: 'jm_kumo', name: 'Kumo', language: 'ja-JP', gender: 'male' },
      // Spanish
      { id: 'ef_dora', name: 'Dora', language: 'es-ES', gender: 'female' },
      { id: 'em_alex', name: 'Alex', language: 'es-ES', gender: 'male' },
      { id: 'em_santa', name: 'Santa', language: 'es-ES', gender: 'male' },
      // French
      { id: 'ff_siwis', name: 'Siwis', language: 'fr-FR', gender: 'female' },
      // Hindi
      { id: 'hf_alpha', name: 'Alpha', language: 'hi-IN', gender: 'female' },
      { id: 'hf_beta', name: 'Beta', language: 'hi-IN', gender: 'female' },
      { id: 'hm_omega', name: 'Omega', language: 'hi-IN', gender: 'male' },
      { id: 'hm_psi', name: 'Psi', language: 'hi-IN', gender: 'male' },
      // Italian
      { id: 'if_sara', name: 'Sara', language: 'it-IT', gender: 'female' },
      { id: 'im_nicola', name: 'Nicola', language: 'it-IT', gender: 'male' },
      // Brazilian Portuguese
      { id: 'pf_dora', name: 'Dora', language: 'pt-BR', gender: 'female' },
      { id: 'pm_alex', name: 'Alex', language: 'pt-BR', gender: 'male' },
      { id: 'pm_santa', name: 'Santa', language: 'pt-BR', gender: 'male' },
    ],
    supportedFormats: ['wav'],
    speedRange: { min: 0.25, max: 4.0, default: 1.0 },
  },
};

/**
 * ASR Provider Registry
 *
 * Central registry for all ASR providers.
 * Keep in sync with ASRProviderId type definition.
 */
export const ASR_PROVIDERS: Record<BuiltInASRProviderId, ASRProviderConfig> = {
  'openai-whisper': {
    id: 'openai-whisper',
    name: 'OpenAI Whisper',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    icon: '/logos/openai.svg',
    models: [
      { id: 'gpt-4o-mini-transcribe', name: 'GPT-4o Mini Transcribe' },
      { id: 'gpt-4o-transcribe', name: 'GPT-4o Transcribe' },
      { id: 'whisper-1', name: 'Whisper-1' },
    ],
    defaultModelId: 'gpt-4o-mini-transcribe',
    supportedLanguages: [
      // OpenAI Whisper supports 58 languages (as of official docs)
      // Source: https://platform.openai.com/docs/guides/speech-to-text
      'auto', // Auto-detect
      // Hot languages (commonly used)
      'zh', // Chinese
      'en', // English
      'ja', // Japanese
      'ko', // Korean
      'es', // Spanish
      'fr', // French
      'de', // German
      'ru', // Russian
      'ar', // Arabic
      'pt', // Portuguese
      'it', // Italian
      'hi', // Hindi
      // Other languages (alphabetical)
      'af', // Afrikaans
      'hy', // Armenian
      'az', // Azerbaijani
      'be', // Belarusian
      'bs', // Bosnian
      'bg', // Bulgarian
      'ca', // Catalan
      'hr', // Croatian
      'cs', // Czech
      'da', // Danish
      'nl', // Dutch
      'et', // Estonian
      'fi', // Finnish
      'gl', // Galician
      'el', // Greek
      'he', // Hebrew
      'hu', // Hungarian
      'is', // Icelandic
      'id', // Indonesian
      'kn', // Kannada
      'kk', // Kazakh
      'lv', // Latvian
      'lt', // Lithuanian
      'mk', // Macedonian
      'ms', // Malay
      'mr', // Marathi
      'mi', // Maori
      'ne', // Nepali
      'no', // Norwegian
      'fa', // Persian
      'pl', // Polish
      'ro', // Romanian
      'sr', // Serbian
      'sk', // Slovak
      'sl', // Slovenian
      'sw', // Swahili
      'sv', // Swedish
      'tl', // Tagalog
      'ta', // Tamil
      'th', // Thai
      'tr', // Turkish
      'uk', // Ukrainian
      'ur', // Urdu
      'vi', // Vietnamese
      'cy', // Welsh
    ],
    supportedFormats: ['mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'wav', 'webm'],
  },

  'qwen-asr': {
    id: 'qwen-asr',
    name: 'Qwen ASR (阿里云百炼)',
    requiresApiKey: true,
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    icon: '/logos/bailian.svg',
    models: [{ id: 'qwen3-asr-flash', name: 'Qwen3 ASR Flash' }],
    defaultModelId: 'qwen3-asr-flash',
    supportedLanguages: [
      // Qwen ASR supports 27 languages + auto-detect
      // If language is uncertain or mixed (e.g. Chinese-English-Japanese-Korean), use "auto" (do not specify language parameter)
      'auto', // Auto-detect (do not specify language parameter)
      // Hot languages (commonly used)
      'zh', // Chinese (Mandarin, Sichuanese, Minnan, Wu dialects)
      'yue', // Cantonese
      'en', // English
      'ja', // Japanese
      'ko', // Korean
      'de', // German
      'fr', // French
      'ru', // Russian
      'es', // Spanish
      'pt', // Portuguese
      'ar', // Arabic
      'it', // Italian
      'hi', // Hindi
      // Other languages (alphabetical)
      'cs', // Czech
      'da', // Danish
      'fi', // Finnish
      'fil', // Filipino
      'id', // Indonesian
      'is', // Icelandic
      'ms', // Malay
      'no', // Norwegian
      'pl', // Polish
      'sv', // Swedish
      'th', // Thai
      'tr', // Turkish
      'uk', // Ukrainian
      'vi', // Vietnamese
    ],
    supportedFormats: ['mp3', 'wav', 'webm', 'm4a', 'flac'],
  },

  'azure-asr': {
    id: 'azure-asr',
    name: 'Azure STT',
    requiresApiKey: true,
    defaultBaseUrl: 'https://{region}.api.cognitive.microsoft.com',
    icon: '/logos/azure.svg',
    models: [],
    defaultModelId: '',
    supportedLanguages: [
      'auto',
      'en',
      'zh',
      'ja',
      'ko',
      'de',
      'fr',
      'es',
      'it',
      'pt',
      'ru',
      'ar',
      'hi',
    ],
    supportedFormats: ['wav', 'ogg', 'webm', 'mp3', 'flac', 'm4a'],
  },

  'browser-native': {
    id: 'browser-native',
    name: '浏览器原生 ASR (Web Speech API)',
    requiresApiKey: false,
    icon: '/logos/browser.svg',
    models: [],
    defaultModelId: '',
    supportedLanguages: [
      // Chinese variants
      'zh-CN', // Mandarin (Simplified, China)
      'zh-TW', // Mandarin (Traditional, Taiwan)
      'zh-HK', // Cantonese (Hong Kong)
      'yue-Hant-HK', // Cantonese (Traditional)
      // English variants
      'en-US', // English (United States)
      'en-GB', // English (United Kingdom)
      'en-AU', // English (Australia)
      'en-CA', // English (Canada)
      'en-IN', // English (India)
      'en-NZ', // English (New Zealand)
      'en-ZA', // English (South Africa)
      // Japanese & Korean
      'ja-JP', // Japanese (Japan)
      'ko-KR', // Korean (South Korea)
      // European languages
      'de-DE', // German (Germany)
      'fr-FR', // French (France)
      'es-ES', // Spanish (Spain)
      'es-MX', // Spanish (Mexico)
      'es-AR', // Spanish (Argentina)
      'es-CO', // Spanish (Colombia)
      'it-IT', // Italian (Italy)
      'pt-BR', // Portuguese (Brazil)
      'pt-PT', // Portuguese (Portugal)
      'ru-RU', // Russian (Russia)
      'nl-NL', // Dutch (Netherlands)
      'pl-PL', // Polish (Poland)
      'cs-CZ', // Czech (Czech Republic)
      'da-DK', // Danish (Denmark)
      'fi-FI', // Finnish (Finland)
      'sv-SE', // Swedish (Sweden)
      'no-NO', // Norwegian (Norway)
      'tr-TR', // Turkish (Turkey)
      'el-GR', // Greek (Greece)
      'hu-HU', // Hungarian (Hungary)
      'ro-RO', // Romanian (Romania)
      'sk-SK', // Slovak (Slovakia)
      'bg-BG', // Bulgarian (Bulgaria)
      'hr-HR', // Croatian (Croatia)
      'ca-ES', // Catalan (Spain)
      // Middle East & Asia
      'ar-SA', // Arabic (Saudi Arabia)
      'ar-EG', // Arabic (Egypt)
      'he-IL', // Hebrew (Israel)
      'hi-IN', // Hindi (India)
      'th-TH', // Thai (Thailand)
      'vi-VN', // Vietnamese (Vietnam)
      'id-ID', // Indonesian (Indonesia)
      'ms-MY', // Malay (Malaysia)
      'fil-PH', // Filipino (Philippines)
      // Other
      'af-ZA', // Afrikaans (South Africa)
      'uk-UA', // Ukrainian (Ukraine)
    ],
    supportedFormats: ['webm'], // MediaRecorder format
  },

  'funasr-asr': {
    id: 'funasr-asr',
    name: 'FunASR',
    requiresApiKey: false,
    defaultBaseUrl: 'http://localhost:8000/v1',
    icon: '/logos/funasr.png',
    models: [
      { id: 'sensevoice', name: 'SenseVoiceSmall' },
      { id: 'paraformer', name: 'Paraformer' },
      { id: 'fun-asr-nano', name: 'Fun-ASR-Nano' },
    ],
    defaultModelId: 'sensevoice',
    supportedLanguages: ['auto', 'zh', 'en', 'ja', 'ko', 'yue'],
    supportedFormats: ['wav'],
  },

  'lemonade-asr': {
    id: 'lemonade-asr',
    name: 'Lemonade ASR',
    requiresApiKey: false,
    defaultBaseUrl: 'http://localhost:13305/v1',
    icon: '/logos/lemonade.svg',
    models: [
      { id: 'Whisper-Base', name: 'Whisper Base' },
      { id: 'Whisper-Large-v3', name: 'Whisper Large v3' },
      { id: 'Whisper-Large-v3-Turbo', name: 'Whisper Large v3 Turbo' },
      { id: 'Whisper-Medium', name: 'Whisper Medium' },
      { id: 'Whisper-Small', name: 'Whisper Small' },
      { id: 'Whisper-Tiny', name: 'Whisper Tiny' },
    ],
    defaultModelId: 'Whisper-Base',
    supportedLanguages: CUSTOM_ASR_DEFAULT_LANGUAGES,
    supportedFormats: ['wav'],
  },

  'xiaomi-asr': {
    id: 'xiaomi-asr',
    name: 'Xiaomi MiMo ASR',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    icon: '/logos/xiaomi.svg',
    models: [{ id: 'mimo-v2.5-asr', name: 'MiMo V2.5 ASR' }],
    defaultModelId: 'mimo-v2.5-asr',
    supportedLanguages: ['auto', 'zh', 'en'],
    supportedFormats: ['wav', 'mp3'],
    // `transcribeXiaomiASR` posts to the chat/completions endpoint.
    endpointPath: '/chat/completions',
    // Chunks are transcoded to 16 kHz mono s16le WAV (32 KiB/s) before the
    // provider sees them; 180 s encodes to ~7.5 MB of base64 — under MiMo's
    // 10 MB input_audio cap with headroom for the WAV header.
    maxChunkSeconds: 180,
  },

  'deepseek-asr': {
    id: 'deepseek-asr',
    name: 'DeepSeek ASR',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    endpointPath: '/tools/asr',
    icon: '/logos/deepseek.svg',
    // The speech API has no model parameter.
    models: [],
    defaultModelId: '',
    // No language parameter: the language is detected from the audio.
    supportedLanguages: ['auto'],
    // 16-bit PCM WAV or Ogg Opus. Browser recordings (WebM) are transcoded
    // to WAV client-side before upload.
    supportedFormats: ['wav', 'ogg'],
    // One request takes at most 120 seconds of audio (and 8 MiB). Media
    // chunks are 16 kHz mono s16le WAV (32 KiB/s), so 110 s is ~3.4 MiB and
    // stays under the duration cap with headroom for segment rounding.
    maxChunkSeconds: 110,
  },

  'lokutor-asr': {
    id: 'lokutor-asr',
    name: 'Lokutor ASR',
    requiresApiKey: true,
    defaultBaseUrl: 'https://api.lokutor.com/v1',
    // OpenAI-compatible: served by the same request code as custom endpoints.
    endpointPath: '/audio/transcriptions',
    // The API accepts OpenAI's model id; there is one model.
    models: [{ id: 'whisper-1', name: 'Lokutor ASR' }],
    defaultModelId: 'whisper-1',
    // No Chinese, Japanese or Korean.
    supportedLanguages: ['auto', ...LOKUTOR_SPEECH_LANGUAGES],
    // Up to 25 MB a request. Browser recordings (WebM) are sent as they are;
    // the default 600 s media chunks are ~19 MB of 16 kHz mono WAV.
    supportedFormats: ['mp3', 'm4a', 'webm', 'wav', 'ogg'],
  },
};

/**
 * Default voice for each TTS provider.
 * Used when switching providers or testing a non-active provider.
 */
export const DEFAULT_TTS_VOICES: Record<BuiltInTTSProviderId, string> = {
  'openai-tts': 'alloy',
  'azure-tts': 'zh-CN-XiaoxiaoNeural',
  'glm-tts': 'tongtong',
  'qwen-tts': 'Cherry',
  'voxcpm-tts': VOXCPM_AUTO_VOICE_ID,
  'doubao-tts': 'zh_female_vv_uranus_bigtts',
  'elevenlabs-tts': 'EXAVITQu4vr4xnSDxMaL',
  'minimax-tts': 'female-yujie',
  'xiaomi-tts': 'mimo_default',
  'deepseek-tts': 'stella',
  'lokutor-tts': 'F1',
  'olive-tts': 'teacher',
  'google-tts': 'Kore',
  'lemonade-tts': 'af_heart',
  'browser-native-tts': 'default',
};

export const DEFAULT_TTS_MODELS: Record<BuiltInTTSProviderId, string> = {
  'openai-tts': '',
  'azure-tts': '',
  'glm-tts': 'glm-tts',
  'qwen-tts': 'qwen3-tts-flash',
  'voxcpm-tts': VOXCPM_VLLM_MODEL_ID,
  'doubao-tts': '',
  'elevenlabs-tts': 'eleven_multilingual_v2',
  'minimax-tts': 'speech-2.8-hd',
  'xiaomi-tts': 'mimo-v2.5-tts',
  'deepseek-tts': '',
  'lokutor-tts': 'tts-1',
  'olive-tts': 'olive-tts',
  'google-tts': 'gemini-3.8-flash-lite-tts',
  'lemonade-tts': 'kokoro-v1',
  'browser-native-tts': '',
};

/**
 * Get all available TTS providers (built-in + custom)
 */
export function getAllTTSProviders(
  customProviders?: Record<string, TTSProviderConfig>,
): TTSProviderConfig[] {
  const builtIn = Object.values(TTS_PROVIDERS);
  const custom = customProviders ? Object.values(customProviders) : [];
  return [...builtIn, ...custom];
}

/**
 * Narrow an arbitrary string (e.g. from a persisted document or an imported
 * manifest, where the contract keeps providerId an open string) to a known
 * TTS provider id: a registered built-in provider or the user-defined
 * custom-provider namespace. Anything else must be treated as "no voice".
 */
export function isKnownTTSProviderId(id: string): id is TTSProviderId {
  // Object.hasOwn, not `in`: prototype-chain keys ('toString', 'constructor',
  // …) must not pass a whitelist built from an object literal.
  return Object.hasOwn(TTS_PROVIDERS, id) || isCustomTTSProvider(id);
}

/**
 * Get TTS provider by ID (checks built-in first, then custom)
 */
export function getTTSProvider(
  providerId: TTSProviderId,
  customProviders?: Record<string, TTSProviderConfig>,
): TTSProviderConfig | undefined {
  if (Object.hasOwn(TTS_PROVIDERS, providerId)) {
    return TTS_PROVIDERS[providerId as BuiltInTTSProviderId];
  }
  return customProviders?.[providerId];
}

/**
 * Models a user may pick manually in the UI. The Qwen voice-clone model is
 * excluded: it is never chosen by hand, only resolved implicitly from a picked
 * clone voice (model-follows-voice), so it must not appear in manual model
 * pickers while staying in the provider registry for voice-driven dispatch.
 */
export function getManuallySelectableTTSModels(
  providerId: TTSProviderId,
  customProviders?: Record<string, TTSProviderConfig>,
): TTSProviderConfig['models'] {
  const provider = getTTSProvider(providerId, customProviders);
  return (provider?.models || []).filter((model) => !isQwenVoiceCloneModel(model.id));
}

/**
 * Get voices for a specific TTS provider
 */
export function getTTSVoices(
  providerId: TTSProviderId,
  customProviders?: Record<string, TTSProviderConfig>,
): TTSVoiceInfo[] {
  return getTTSProvider(providerId, customProviders)?.voices || [];
}

/**
 * Get all available ASR providers (built-in + custom)
 */
export function getAllASRProviders(
  customProviders?: Record<string, ASRProviderConfig>,
): ASRProviderConfig[] {
  const builtIn = Object.values(ASR_PROVIDERS);
  const custom = customProviders ? Object.values(customProviders) : [];
  return [...builtIn, ...custom];
}

/**
 * Get ASR provider by ID (checks built-in first, then custom)
 */
export function getASRProvider(
  providerId: ASRProviderId,
  customProviders?: Record<string, ASRProviderConfig>,
): ASRProviderConfig | undefined {
  if (Object.hasOwn(ASR_PROVIDERS, providerId)) {
    return ASR_PROVIDERS[providerId as BuiltInASRProviderId];
  }
  return customProviders?.[providerId];
}

/**
 * Get supported languages for a specific ASR provider
 */
export function getASRSupportedLanguages(
  providerId: ASRProviderId,
  customProviders?: Record<string, ASRProviderConfig>,
): string[] {
  return getASRProvider(providerId, customProviders)?.supportedLanguages || [];
}
