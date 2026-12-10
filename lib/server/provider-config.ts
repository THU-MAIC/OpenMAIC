import {
  ALIDOCMIND_LEGACY_SETTINGS,
  LEGACY_BEARER_TOKEN_ENV,
} from '@/lib/config/provider-migration';
import { presetIdFor } from '@/lib/config/preset-ids';
import { WEB_SEARCH_PROVIDERS } from '@/lib/web-search/constants';
import {
  assertDeploymentModelAuthorized,
  selectsUpstreamModel,
  deploymentAuthorizedModels,
  deploymentDefaultModel,
  ModelAuthorizationError,
} from '@/lib/server/model-config/model-authorization';
import { deploymentConfig } from '@/lib/server/model-config/runtime';
import type { SlotCapability } from '@/lib/config/model-slots';
/**
 * Server-side Provider Configuration
 *
 * Compatibility helpers for request-body settings and operator force-off policy.
 */

import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { createLogger } from '@/lib/logger';
import {
  DEFAULT_QWEN_VOICE_CLONE_TARGET,
  QWEN_VOICE_CLONE_GROUP_ID,
  isQwenCatalogVoice,
  isQwenVoiceCloneModel,
  isVoiceCloneGroupId,
  TTS_PROVIDERS,
} from '@/lib/audio/constants';
import { PDF_PROVIDERS } from '@/lib/pdf/constants';

const log = createLogger('ServerProviderConfig');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ServerProviderEntry {
  apiKey: string;
  baseUrl?: string;
  models?: string[];
  proxy?: string;
  /** Aliyun AccessKey ID (AliDocMind — uses AK/SK instead of a single apiKey). */
  accessKeyId?: string;
  /** Aliyun AccessKey Secret (AliDocMind). */
  accessKeySecret?: string;
}

export interface ServerConfig {
  providers: Record<string, ServerProviderEntry>;
  tts: Record<string, ServerProviderEntry>;
  asr: Record<string, ServerProviderEntry>;
  pdf: Record<string, ServerProviderEntry>;
  image: Record<string, ServerProviderEntry>;
  video: Record<string, ServerProviderEntry>;
  webSearch: Record<string, ServerProviderEntry>;
  /** Provider IDs the operator force-disabled per capability section (server precedence). */
  disabled: Record<CapabilitySection, Set<string>>;
}

// ---------------------------------------------------------------------------
// Env-var prefix mappings
// ---------------------------------------------------------------------------

/** Legacy provider prefixes used for migration warnings. */
const LLM_ENV_MAP: Record<string, string> = {
  OPENAI: 'openai',
  AZURE_OPENAI: 'azure',
  ATLASCLOUD: 'atlascloud',
  ANTHROPIC: 'anthropic',
  GOOGLE: 'google',
  DEEPSEEK: 'deepseek',
  QWEN: 'qwen',
  KIMI: 'kimi',
  MINIMAX: 'minimax',
  GLM: 'glm',
  SILICONFLOW: 'siliconflow',
  DOUBAO: 'doubao',
  OPENROUTER: 'openrouter',
  GROK: 'grok',
  TENCENT: 'tencent-hunyuan',
  TENCENT_HUNYUAN: 'tencent-hunyuan',
  XIAOMI: 'xiaomi',
  MIMO: 'xiaomi',
  TOKENDANCE: 'tokendance',
  OLLAMA: 'ollama',
  LEMONADE: 'lemonade',
  BEDROCK: 'bedrock',
};

const TTS_ENV_MAP: Record<string, string> = {
  TTS_OPENAI: 'openai-tts',
  TTS_AZURE: 'azure-tts',
  TTS_GLM: 'glm-tts',
  TTS_QWEN: 'qwen-tts',
  TTS_VOXCPM: 'voxcpm-tts',
  TTS_DOUBAO: 'doubao-tts',
  TTS_ELEVENLABS: 'elevenlabs-tts',
  TTS_MINIMAX: 'minimax-tts',
  TTS_XIAOMI: 'xiaomi-tts',
  TTS_DEEPSEEK: 'deepseek-tts',
  TTS_GOOGLE: 'google-tts',
  TTS_LEMONADE: 'lemonade-tts',
};

const ASR_ENV_MAP: Record<string, string> = {
  ASR_OPENAI: 'openai-whisper',
  ASR_QWEN: 'qwen-asr',
  ASR_AZURE: 'azure-asr',
  ASR_FUNASR: 'funasr-asr',
  ASR_LEMONADE: 'lemonade-asr',
  ASR_XIAOMI: 'xiaomi-asr',
  ASR_DEEPSEEK: 'deepseek-asr',
};

/** PDF providers declaring legacy env variables, in registry order. */
const PDF_LEGACY_ENV = Object.values(PDF_PROVIDERS).flatMap((provider) =>
  provider.legacyEnv ? [{ provider, env: provider.legacyEnv }] : [],
);
const PDF_ENV_MAP: Record<string, string> = Object.fromEntries(
  PDF_LEGACY_ENV.map(({ provider, env }) => [env.prefix, provider.id]),
);
const IMAGE_ENV_MAP: Record<string, string> = {
  IMAGE_OPENAI: 'openai-image',
  IMAGE_SEEDREAM: 'seedream',
  IMAGE_QWEN_IMAGE: 'qwen-image',
  IMAGE_NANO_BANANA: 'nano-banana',
  IMAGE_MINIMAX: 'minimax-image',
  IMAGE_GROK: 'grok-image',
  IMAGE_GLM: 'glm-image',
  IMAGE_LEMONADE: 'lemonade',
  IMAGE_OPENROUTER: 'openrouter-image',
};

const VIDEO_ENV_MAP: Record<string, string> = {
  VIDEO_SEEDANCE: 'seedance',
  VIDEO_KLING: 'kling',
  VIDEO_MINIMAX: 'minimax-video',
  VIDEO_GROK: 'grok-video',
  VIDEO_HAPPYHORSE: 'happyhorse',
  VIDEO_OPENROUTER: 'openrouter-video',
};

const WEB_SEARCH_ENV_MAP: Record<string, string> = {
  TAVILY: 'tavily',
  EXA: 'exa',
  FIRECRAWL: 'firecrawl',
  BOCHA: 'bocha',
  BRAVE: 'brave',
  BAIDU: 'baidu',
  // WEB_SEARCH_ prefix avoids colliding with ANTHROPIC_* LLM provider vars.
  WEB_SEARCH_CLAUDE: 'claude',
  WEB_SEARCH_MINIMAX: 'minimax',
  // Dedicated prefix avoids colliding with the Doubao LLM provider vars.
  WEB_SEARCH_DOUBAO: 'doubao',
  SEARXNG: 'searxng',
};

// ---------------------------------------------------------------------------
// Force-disable maps
// ---------------------------------------------------------------------------

/**
 * Capability sections that support the operator force-off switch
 * (`<CAP>_<PREFIX>_ENABLED=false`). LLM and PDF are intentionally not included:
 * their enablement stays purely credential-driven.
 */
type CapabilitySection = 'tts' | 'asr' | 'image' | 'video' | 'webSearch';

/**
 * Env prefixes of the operator force-off switch, per capability: the supported
 * way to turn one built-in provider off for the whole deployment, whoever
 * assigns it (#665). Built from the per-section env maps plus the client-only
 * keyless providers that have no credential env (browser-native, ComfyUI).
 * `<PREFIX>_ENABLED=false` disables the provider; an unset or empty value turns
 * nothing off by itself, and the switch never force-enables a provider. Read
 * once per process, so a change applies on restart. The retired
 * `server-providers.yml` form is covered by {@link legacyForceOffSettings}.
 */
const DISABLE_ENV_MAPS: Record<CapabilitySection, Record<string, string>> = {
  tts: {
    ...TTS_ENV_MAP,
    TTS_BROWSER_NATIVE: 'browser-native-tts',
  },
  asr: {
    ...ASR_ENV_MAP,
    ASR_BROWSER_NATIVE: 'browser-native',
  },
  image: {
    ...IMAGE_ENV_MAP,
    // comfyui-image lives in the client-side catalog only (no credential env),
    // but operators may still want to force it off fleet-wide.
    IMAGE_COMFYUI: 'comfyui-image',
  },
  video: { ...VIDEO_ENV_MAP },
  webSearch: {
    ...WEB_SEARCH_ENV_MAP,
    WEB_SEARCH_KIMI: 'kimi',
    WEB_SEARCH_DEEPSEEK: 'deepseek',
  },
};

/** The switch variable that turns each provider off, per capability. */
const DISABLE_ENV_BY_PROVIDER = Object.fromEntries(
  Object.entries(DISABLE_ENV_MAPS).map(([section, map]) => [
    section,
    Object.fromEntries(Object.entries(map).map(([prefix, id]) => [id, `${prefix}_ENABLED`])),
  ]),
) as Record<CapabilitySection, Record<string, string>>;

/** YAML section key per capability (web-search is hyphenated in YAML). */
const YAML_SECTION_KEY: Record<CapabilitySection, string> = {
  tts: 'tts',
  asr: 'asr',
  image: 'image',
  video: 'video',
  webSearch: 'web-search',
};

// ---------------------------------------------------------------------------
// YAML loading (retired server-providers.yml)
// ---------------------------------------------------------------------------

type YamlData = Record<string, unknown>;

function loadYamlFile(filename: string, warnOnFailure = true): YamlData | undefined {
  try {
    const filePath = path.join(/* turbopackIgnore: true */ process.cwd(), filename);
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = yaml.load(raw) as Record<string, unknown> | null;
    if (parsed == null) return {};
    if (!isYamlMapping(parsed)) return undefined;
    return parsed;
  } catch {
    if (warnOnFailure) {
      log.warn(`[ServerProviderConfig] Failed to read force-off settings from ${filename}`);
    }
    return undefined;
  }
}

function isYamlMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasDeprecatedYamlProviderSettings(): boolean {
  const data = loadYamlFile(DEFAULT_FILENAME, false);
  if (!data) return true;
  const forceOffSections: ReadonlySet<string> = new Set(Object.values(YAML_SECTION_KEY));
  return Object.entries(data).some(([section, entries]) => {
    if (!isYamlMapping(entries)) return true;
    return Object.values(entries).some(
      (entry) =>
        !forceOffSections.has(section) ||
        !isYamlMapping(entry) ||
        entry.enabled !== false ||
        Object.keys(entry).length !== 1,
    );
  });
}

interface YamlForceOffEntry {
  section: CapabilitySection;
  id: string;
}

/**
 * The `<section>.<id>.enabled: false` entries of a retired server-providers.yml.
 * Any id counts, known or not, so an entry nothing replaces still fails closed.
 */
function yamlForceOffEntries(data: YamlData): YamlForceOffEntry[] {
  return (Object.keys(DISABLE_ENV_MAPS) as CapabilitySection[]).flatMap((section) => {
    const entries = data[YAML_SECTION_KEY[section]];
    if (!isYamlMapping(entries)) return [];
    return Object.entries(entries)
      .filter(([, entry]) => isYamlMapping(entry) && entry.enabled === false)
      .map(([id]) => ({ section, id }));
  });
}

// ---------------------------------------------------------------------------
// Env-var helpers
// ---------------------------------------------------------------------------

/** Parse a boolean-ish env value. Falsey words ⇒ false; anything else ⇒ true. */
function parseBooleanEnv(raw: string): boolean {
  return !/^(false|0|no|off)$/i.test(raw.trim());
}

/**
 * Collect provider IDs the operator force-disabled per capability section:
 * the `enabled: false` entries of a retired server-providers.yml, which still
 * apply until the operator deletes the file, then the `<CAP>_<PREFIX>_ENABLED`
 * switches. A switch that parses as true overrides a YAML disable (env
 * precedence). Unset / empty values are "no opinion": they never override a
 * YAML disable. The `_ENABLED` vars can only disable; they never create or
 * force-enable a provider entry.
 */
function collectDisabledProviders(
  yamlEntries: readonly YamlForceOffEntry[],
): Record<CapabilitySection, Set<string>> {
  const disabled: Record<CapabilitySection, Set<string>> = {
    tts: new Set<string>(),
    asr: new Set<string>(),
    image: new Set<string>(),
    video: new Set<string>(),
    webSearch: new Set<string>(),
  };
  for (const { section, id } of yamlEntries) disabled[section].add(id);
  for (const section of Object.keys(DISABLE_ENV_MAPS) as CapabilitySection[]) {
    for (const [prefix, providerId] of Object.entries(DISABLE_ENV_MAPS[section])) {
      const raw = process.env[`${prefix}_ENABLED`];
      // Treat unset / empty (e.g. a blank CI-templated value) as "no opinion" so
      // it never silently overrides an explicit YAML disable.
      if (raw === undefined || raw.trim() === '') continue;
      if (parseBooleanEnv(raw)) disabled[section].delete(providerId);
      else disabled[section].add(providerId);
    }
  }
  return disabled;
}

// ---------------------------------------------------------------------------
// Module-level cache (process singleton)
// ---------------------------------------------------------------------------

const DEFAULT_FILENAME = 'server-providers.yml';
const ALIDOCMIND_PROVIDER_ID = 'alidocmind';
let config: ServerConfig | undefined;

export function deprecatedProviderSettings(
  env: Readonly<Record<string, string | undefined>>,
  referencedEnv: ReadonlySet<string>,
): string[] {
  const prefixes = new Set(
    [
      LLM_ENV_MAP,
      TTS_ENV_MAP,
      ASR_ENV_MAP,
      PDF_ENV_MAP,
      IMAGE_ENV_MAP,
      VIDEO_ENV_MAP,
      WEB_SEARCH_ENV_MAP,
    ].flatMap((map) => Object.keys(map)),
  );
  const names = [
    ...Array.from(prefixes).flatMap((prefix) =>
      ['API_KEY', 'BASE_URL', 'MODELS'].map((suffix) => `${prefix}_${suffix}`),
    ),
    ...ALIDOCMIND_LEGACY_SETTINGS,
    LEGACY_BEARER_TOKEN_ENV,
    'BEDROCK_REGION',
    'DEFAULT_IMAGE_PROVIDER',
    'DEFAULT_MODEL',
    'MODEL_FALLBACK',
    'MODEL_ROUTES',
    ...Object.values(WEB_SEARCH_PROVIDERS).flatMap(({ enableEnvVar }) =>
      enableEnvVar && env[enableEnvVar]?.trim() && parseBooleanEnv(env[enableEnvVar])
        ? [enableEnvVar]
        : [],
    ),
  ];
  const detected = [...new Set(names)].filter(
    (name) => env[name]?.trim() && !referencedEnv.has(name),
  );
  if (hasDeprecatedYamlProviderSettings()) detected.push(DEFAULT_FILENAME);
  return detected.sort();
}

/**
 * The `enabled: false` entries still left in a retired server-providers.yml,
 * each with the switch variable that replaces it (none for an id that has no
 * switch), for the startup log. Never repeats a configured value.
 */
export function legacyForceOffSettings(): {
  /** The YAML section, as written in the file (`web-search`, not `webSearch`). */
  section: string;
  id: string;
  /** The entry as written, e.g. `tts.azure-tts.enabled: false`. */
  setting: string;
  /** The switch variable that replaces it, e.g. `TTS_AZURE_ENABLED`. */
  replacement?: string;
}[] {
  const data = loadYamlFile(DEFAULT_FILENAME, false);
  if (!data) return [];
  return yamlForceOffEntries(data).map(({ section, id }) => {
    const yamlSection = YAML_SECTION_KEY[section];
    const replacement = Object.hasOwn(DISABLE_ENV_BY_PROVIDER[section], id)
      ? DISABLE_ENV_BY_PROVIDER[section][id]
      : undefined;
    return {
      section: yamlSection,
      id,
      setting: `${yamlSection}.${id}.enabled: false`,
      ...(replacement ? { replacement } : {}),
    };
  });
}
/**
 * Server-owned AliDocMind AK/SK, if this deployment manages the provider.
 * Returns undefined when AliDocMind is not server-configured (client must
 * supply its own credentials).
 */
export function resolveManagedAliDocMindCredentials():
  | { accessKeyId: string; accessKeySecret: string; baseUrl?: string }
  | undefined {
  const entry = getConfig().pdf[ALIDOCMIND_PROVIDER_ID];
  if (entry?.accessKeyId && entry?.accessKeySecret) {
    return {
      accessKeyId: entry.accessKeyId,
      accessKeySecret: entry.accessKeySecret,
      baseUrl: entry.baseUrl,
    };
  }
  return undefined;
}

/** Provider-neutral extraction input populated from server-managed media credentials. */
export function resolveServerMediaExtractorConfig(): {
  providerId: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  baseUrl?: string;
  allowEnvFallback: boolean;
} {
  const credentials = resolveManagedAliDocMindCredentials();
  return {
    providerId: '',
    accessKeyId: credentials?.accessKeyId,
    accessKeySecret: credentials?.accessKeySecret,
    baseUrl: credentials?.baseUrl,
    allowEnvFallback: false,
  };
}

function getConfig(): ServerConfig {
  // server-providers.yml is retired; its `enabled: false` entries still apply
  // until the operator deletes the file, and startup logs each (see
  // legacyForceOffSettings).
  return (config ??= {
    providers: {},
    tts: {},
    asr: {},
    pdf: {},
    image: {},
    video: {},
    webSearch: {},
    disabled: collectDisabledProviders(yamlForceOffEntries(loadYamlFile(DEFAULT_FILENAME) ?? {})),
  });
}

// ---------------------------------------------------------------------------
// Managed-provider resolution
//
// A provider is "server-managed" iff the operator configured it (an entry is
// present in the server config). Managed providers are admin-owned and NOT
// overridable from the client: the server key and base URL are authoritative
// and any client-sent key/baseUrl is ignored. Unmanaged providers (the user's
// own custom credentials) resolve purely from the client value. This single
// rule removes the tri-state where a client base URL could partially override
// server config (the bug class #533 patched route-by-route).
// ---------------------------------------------------------------------------

type ProviderSection = 'providers' | 'tts' | 'asr' | 'pdf' | 'image' | 'video' | 'webSearch';

/**
 * The operator's entry for a provider, or undefined. Provider ids come from
 * requests, so only the section's own keys count: an id such as `constructor`
 * or `__proto__` must not resolve to an inherited object property.
 */
function serverEntry(
  section: ProviderSection,
  providerId: string,
): ServerProviderEntry | undefined {
  const entries = getConfig()[section];
  return Object.hasOwn(entries, providerId) ? entries[providerId] : undefined;
}

/** Whether the operator configured this provider in the given section. */
export function isServerConfiguredProvider(section: ProviderSection, providerId: string): boolean {
  return serverEntry(section, providerId) !== undefined;
}

/** Whether the operator force-disabled this provider in the given capability section (server precedence). */
export function isServerProviderDisabled(section: CapabilitySection, providerId: string): boolean {
  return getConfig().disabled[section].has(providerId);
}

/**
 * Enabled-provider resolver: the provider IDs of a capability listing that
 * this deployment actually serves — present in the listing and not
 * force-disabled (`{ disabled: true }`, #665). The provider-config API
 * deliberately includes force-disabled providers so admin surfaces can show
 * them; every capability consumer (agent tool selectors and gates, server
 * default resolution) must resolve enabledness through this — disable wins.
 */
export function enabledProviderIds<T extends { disabled?: boolean }>(
  listing: Record<string, T>,
): string[] {
  return Object.keys(listing).filter((id) => !listing[id]?.disabled);
}

function resolveSectionApiKey(
  section: ProviderSection,
  providerId: string,
  clientKey?: string,
): string {
  const entry = serverEntry(section, providerId);
  if (entry) return entry.apiKey || ''; // managed: server key is authoritative
  return clientKey || ''; // unmanaged: client-supplied key only
}

function resolveSectionBaseUrl(
  section: ProviderSection,
  providerId: string,
  clientBaseUrl?: string,
): string | undefined {
  const entry = serverEntry(section, providerId);
  if (entry) return entry.baseUrl; // managed: server base URL is authoritative
  return clientBaseUrl; // unmanaged: client-supplied base URL only
}

// ---------------------------------------------------------------------------
// Public API — LLM
// ---------------------------------------------------------------------------

/**
 * The resolved server provider configuration (YAML plus environment, with the
 * operator's force-off switches), for translating it into the model
 * configuration of RFC #1701. Read-only: callers must not mutate it.
 */
export function getServerProviderConfig(): Readonly<ServerConfig> {
  return getConfig();
}

/**
 * Returns server-configured LLM providers. Exposes only the allowed model list
 * and the "managed" flag (presence in this map) — never the API key or the
 * base URL, which can reveal internal gateway/proxy infrastructure.
 */
export function getServerProviders(): Record<string, { models?: string[] }> {
  const cfg = getConfig();
  const result: Record<string, { models?: string[] }> = {};
  for (const [id, entry] of Object.entries(cfg.providers)) {
    result[id] = {};
    if (entry.models && entry.models.length > 0) result[id].models = entry.models;
  }
  return result;
}

/** Resolve API key. Managed provider ⇒ server key; otherwise client key. */
export function resolveApiKey(providerId: string, clientKey?: string): string {
  return resolveSectionApiKey('providers', providerId, clientKey);
}

/** Resolve base URL. Managed provider ⇒ server URL; otherwise client URL. */
export function resolveBaseUrl(providerId: string, clientBaseUrl?: string): string | undefined {
  return resolveSectionBaseUrl('providers', providerId, clientBaseUrl);
}

/** Resolve proxy URL for a provider (server config only) */
export function resolveProxy(providerId: string): string | undefined {
  return serverEntry('providers', providerId)?.proxy;
}

// ---------------------------------------------------------------------------
// Public API — TTS
// ---------------------------------------------------------------------------

/**
 * Returns TTS providers the client must know about: server-managed providers
 * (presence = managed flag, no base URLs) plus operator force-disabled
 * providers (`{ disabled: true }`). A force-disabled provider is reported as
 * disabled even when it is otherwise configured — disable wins (#665).
 */
export function getServerTTSProviders(): Record<string, { disabled?: boolean }> {
  const cfg = getConfig();
  const result: Record<string, { disabled?: boolean }> = {};
  for (const id of Object.keys(cfg.tts)) result[id] = {};
  for (const id of cfg.disabled.tts) result[id] = { disabled: true };
  return result;
}

/**
 * TTS providers this deployment actually serves: present in server config and
 * not force-disabled. Browser-native voices are excluded (no static voice list
 * and no server-side synthesis without a configured backend).
 */
export function enabledServerTTSProviderIds(): string[] {
  return Object.entries(getServerTTSProviders())
    .filter(([id, info]) => id !== 'browser-native-tts' && !info.disabled)
    .map(([id]) => id);
}

export function resolveTTSApiKey(providerId: string, clientKey?: string): string {
  return resolveSectionApiKey('tts', providerId, clientKey);
}

/** Whether the operator force-disabled this TTS provider (server precedence, #665). */
export function isServerTTSProviderDisabled(providerId: string): boolean {
  return isServerProviderDisabled('tts', providerId);
}

export function resolveTTSBaseUrl(providerId: string, clientBaseUrl?: string): string | undefined {
  return (
    resolveSectionBaseUrl('tts', providerId, clientBaseUrl) ||
    TTS_PROVIDERS[providerId as keyof typeof TTS_PROVIDERS]?.defaultBaseUrl
  );
}

/** Resolve the server-only Qwen VC model override without exposing env values to clients. */
export function resolveQwenVoiceCloneModel(): string {
  const configured = process.env.TTS_QWEN_VOICE_CLONE_MODEL?.trim();
  return !configured || configured === QWEN_VOICE_CLONE_GROUP_ID
    ? DEFAULT_QWEN_VOICE_CLONE_TARGET
    : configured;
}

export class TTSModelNotAllowedError extends Error {
  readonly code = 'INVALID_REQUEST';
  readonly httpStatus = 400;

  constructor(providerId: string, modelId: string) {
    super(`Model "${modelId}" is not allowed for provider "${providerId}"`);
    this.name = 'TTSModelNotAllowedError';
  }
}

/**
 * The TTS model of a configured slot: its own model, with only the voice
 * compatibility rules of `resolveTTSModel` applied (a cloned voice speaks
 * through the clone model, a catalog voice never does). Legacy server pins do
 * not apply.
 */
export function slotTTSModel(
  providerId: string,
  modelId: string | undefined,
  voiceId?: string,
  configuredVoices?: readonly { id: string }[],
): string | undefined {
  return ttsModelFor(providerId, [], modelId, voiceId, configuredVoices);
}

/** Resolve a TTS model authorized by the deployment, or the BYOK client's choice. */
export function resolveTTSModel(
  providerId: string,
  clientModel?: string,
  voiceId?: string,
  configuredVoices?: readonly { id: string }[],
): string | undefined {
  // Saved clone groups do not name upstream models. Resolve those before authorization;
  // explicit model requests and the final wire model both still need authorization.
  const requestedModel = isVoiceCloneGroupId(providerId, clientModel?.trim())
    ? ttsModelFor(providerId, [], clientModel?.trim(), voiceId, configuredVoices)
    : clientModel;
  const requested = resolveManagedMediaModel('tts', providerId, requestedModel);
  const model = ttsModelFor(providerId, [], requested, voiceId, configuredVoices);
  // Voice compatibility may change the wire model; it still needs authorization.
  return resolveManagedMediaModel('tts', providerId, model);
}

function ttsModelFor(
  providerId: string,
  pinnedModels: string[],
  clientModel?: string,
  voiceId?: string,
  configuredVoices?: readonly { id: string }[],
): string | undefined {
  if (providerId === 'qwen-tts') {
    const vcModel = resolveQwenVoiceCloneModel();
    const requestedIsVCSentinel = !!clientModel && isQwenVoiceCloneModel(clientModel, vcModel);
    const normalizedClientModel = requestedIsVCSentinel ? vcModel : clientModel;
    const allowedModels = new Set([...pinnedModels, vcModel]);

    if (
      pinnedModels.length > 0 &&
      normalizedClientModel &&
      !allowedModels.has(normalizedClientModel)
    ) {
      throw new TTSModelNotAllowedError(providerId, normalizedClientModel);
    }

    if (voiceId) {
      if (!isQwenCatalogVoice(voiceId, configuredVoices)) return vcModel;
      const pinnedCatalogModel = pinnedModels.find((model) => model !== vcModel);
      if (pinnedModels.length > 0 && !pinnedCatalogModel) {
        throw new TTSModelNotAllowedError(providerId, TTS_PROVIDERS['qwen-tts'].defaultModelId);
      }
      // Self-heal persisted VC-model + catalog-voice wedges. Prefer the first
      // operator-pinned non-VC model, otherwise the catalog default.
      if (normalizedClientModel === vcModel) {
        return pinnedCatalogModel || TTS_PROVIDERS['qwen-tts'].defaultModelId;
      }
    }

    if (normalizedClientModel) return normalizedClientModel;
    if (pinnedModels.length > 0) return pinnedModels[0];
    return undefined;
  }

  if (pinnedModels.length > 0) return pinnedModels[0];
  return clientModel;
}

// ---------------------------------------------------------------------------
// Public API — ASR
// ---------------------------------------------------------------------------

/**
 * Returns ASR providers the client must know about: server-managed providers
 * (presence = managed flag) plus operator force-disabled providers
 * (`{ disabled: true }`), mirroring the TTS listing — disable wins (#665).
 */
export function getServerASRProviders(): Record<string, { disabled?: boolean }> {
  const cfg = getConfig();
  const result: Record<string, { disabled?: boolean }> = {};
  for (const id of Object.keys(cfg.asr)) result[id] = {};
  for (const id of cfg.disabled.asr) result[id] = { disabled: true };
  return result;
}

export function resolveASRApiKey(providerId: string, clientKey?: string): string {
  return resolveSectionApiKey('asr', providerId, clientKey);
}

export function resolveASRBaseUrl(providerId: string, clientBaseUrl?: string): string | undefined {
  return resolveSectionBaseUrl('asr', providerId, clientBaseUrl);
}

/** First operator-configured ASR provider that is not force-disabled. */
export function resolveServerASRProviderId(): string | undefined {
  const cfg = getConfig();
  return Object.keys(cfg.asr).find((id) => !cfg.disabled.asr.has(id));
}

/** Resolve the asr model, refusing unlisted models on server-managed credentials. */
export function resolveASRModel(providerId: string, clientModel?: string): string | undefined {
  return resolveManagedMediaModel('asr', providerId, clientModel);
}

// ---------------------------------------------------------------------------
// Public API — PDF
// ---------------------------------------------------------------------------

/** Returns server-configured PDF providers (managed flag only, no base URLs). */
export function getServerPDFProviders(): Record<string, Record<string, never>> {
  return Object.fromEntries(Object.keys(getConfig().pdf).map((id) => [id, {}]));
}

export function resolvePDFApiKey(providerId: string, clientKey?: string): string {
  return resolveSectionApiKey('pdf', providerId, clientKey);
}

export function resolvePDFBaseUrl(providerId: string, clientBaseUrl?: string): string | undefined {
  return resolveSectionBaseUrl('pdf', providerId, clientBaseUrl);
}

// ---------------------------------------------------------------------------
// Public API — Image Generation
// ---------------------------------------------------------------------------

/**
 * Returns image providers the client must know about: server-managed providers
 * (allowed models only, no base URLs) plus operator force-disabled providers
 * (`{ disabled: true }`), mirroring the TTS listing — disable wins (#665).
 */
export function getServerImageProviders(): Record<
  string,
  { models?: string[]; disabled?: boolean }
> {
  const cfg = getConfig();
  const result: Record<string, { models?: string[]; disabled?: boolean }> = {};
  for (const [id, entry] of Object.entries(cfg.image)) {
    result[id] = {};
    if (entry.models && entry.models.length > 0) result[id].models = entry.models;
  }
  for (const id of cfg.disabled.image) result[id] = { disabled: true };
  return result;
}

export function resolveImageApiKey(providerId: string, clientKey?: string): string {
  return resolveSectionApiKey('image', providerId, clientKey);
}

export function resolveImageBaseUrl(
  providerId: string,
  clientBaseUrl?: string,
): string | undefined {
  return resolveSectionBaseUrl('image', providerId, clientBaseUrl);
}

/**
 * Resolve the server-side default image provider, used when the client sends
 * no provider preference: the first operator-configured image provider that is
 * not force-disabled. Returns undefined when no image provider is enabled at
 * all (callers fail loud).
 */
export function resolveServerImageProviderId(): string | undefined {
  const disabled = getConfig().disabled.image;
  return Object.keys(getConfig().image).find((id) => !disabled.has(id));
}

/** Resolve the image model, refusing unlisted models on server-managed credentials. */
export function resolveImageModel(providerId: string, clientModel?: string): string | undefined {
  return resolveManagedMediaModel('image', providerId, clientModel);
}

// ---------------------------------------------------------------------------
// Public API — Video Generation
// ---------------------------------------------------------------------------

/**
 * Returns video providers the client must know about: server-managed providers
 * (presence = managed flag) plus operator force-disabled providers
 * (`{ disabled: true }`), mirroring the TTS listing — disable wins (#665).
 */
export function getServerVideoProviders(): Record<
  string,
  { models?: string[]; disabled?: boolean }
> {
  const cfg = getConfig();
  const result: Record<string, { models?: string[]; disabled?: boolean }> = {};
  for (const [id, entry] of Object.entries(cfg.video)) {
    result[id] = {};
    if (entry.models && entry.models.length > 0) result[id].models = entry.models;
  }
  for (const id of cfg.disabled.video) result[id] = { disabled: true };
  return result;
}

export function resolveVideoApiKey(providerId: string, clientKey?: string): string {
  return resolveSectionApiKey('video', providerId, clientKey);
}

export function resolveVideoBaseUrl(
  providerId: string,
  clientBaseUrl?: string,
): string | undefined {
  return resolveSectionBaseUrl('video', providerId, clientBaseUrl);
}

/**
 * Resolve the server-side default video provider, used when the client sends
 * no provider preference: the first operator-configured video provider that is
 * not force-disabled. Returns undefined when no video provider is enabled at
 * all (callers fail loud).
 */
export function resolveServerVideoProviderId(): string | undefined {
  const disabled = getConfig().disabled.video;
  return Object.keys(getConfig().video).find((id) => !disabled.has(id));
}

/** Resolve the video model, refusing unlisted models on server-managed credentials. */
export function resolveVideoModel(providerId: string, clientModel?: string): string | undefined {
  return resolveManagedMediaModel('video', providerId, clientModel);
}

// ---------------------------------------------------------------------------
// Public API — Web Search
// ---------------------------------------------------------------------------

/**
 * Returns web-search providers the client must know about: server-managed
 * providers (presence = managed flag) plus operator force-disabled providers
 * (`{ disabled: true }`), mirroring the TTS listing — disable wins (#665).
 */
export function getServerWebSearchProviders(): Record<string, { disabled?: boolean }> {
  const cfg = getConfig();
  const result: Record<string, { disabled?: boolean }> = {};
  for (const id of Object.keys(cfg.webSearch)) result[id] = {};
  for (const id of cfg.disabled.webSearch) result[id] = { disabled: true };
  return result;
}

/**
 * Resolve web search API key.
 *
 * Backward-compatible call shapes:
 * - resolveWebSearchApiKey(clientKey) -> Tavily key resolution
 * - resolveWebSearchApiKey(providerId, clientKey) -> provider-specific resolution
 */
export function resolveWebSearchApiKey(clientKey?: string): string;
export function resolveWebSearchApiKey(providerId: string, clientKey?: string): string;
export function resolveWebSearchApiKey(providerIdOrClientKey?: string, clientKey?: string): string {
  const hasProviderId = arguments.length >= 2;
  const providerId = hasProviderId ? providerIdOrClientKey || 'tavily' : 'tavily';
  const effectiveClientKey = hasProviderId ? clientKey : providerIdOrClientKey;
  return resolveSectionApiKey('webSearch', providerId, effectiveClientKey);
}

export function resolveWebSearchBaseUrl(
  providerId: string,
  clientBaseUrl?: string,
): string | undefined {
  return resolveSectionBaseUrl('webSearch', providerId, clientBaseUrl);
}

/** Resolve a model-based search provider's authorized model, or the BYOK client's choice. */
export function resolveWebSearchModel(
  providerId: string,
  clientModel?: string,
): string | undefined {
  return resolveManagedMediaModel('webSearch', providerId, clientModel);
}

export function resolveServerWebSearchProviderId(preferredProviderId?: string): string | undefined {
  const webSearch = getConfig().webSearch;
  const disabled = getConfig().disabled.webSearch;
  const enabled = (id: string) => !disabled.has(id);
  if (
    preferredProviderId &&
    enabled(preferredProviderId) &&
    webSearch[preferredProviderId]?.apiKey
  ) {
    return preferredProviderId;
  }
  if (enabled('tavily') && webSearch.tavily?.apiKey) return 'tavily';
  if (enabled('exa') && webSearch.exa?.apiKey) return 'exa';
  if (enabled('bocha') && webSearch.bocha?.apiKey) return 'bocha';
  if (enabled('baidu') && webSearch.baidu?.apiKey) return 'baidu';
  if (enabled('minimax') && webSearch.minimax?.apiKey) return 'minimax';
  if (enabled('claude') && webSearch.claude?.apiKey) return 'claude';
  if (enabled('firecrawl') && webSearch.firecrawl?.apiKey) return 'firecrawl';
  return Object.keys(webSearch).find(enabled);
}

/**
 * Opt-in concurrency for parallel scene-content generation (#572).
 *
 * Returns the server-configured `PARALLEL_SCENE_CONCURRENCY`, clamped to
 * [0, 10]. `0` (the default) means the client keeps the original serial
 * generation loop; a value `> 1` enables the hybrid two-phase path. Kept
 * server-side because many deployments use API keys with low per-key
 * concurrency quotas, where a bursty default would surface as 429s.
 */
export function getParallelSceneConcurrency(): number {
  const raw = Number.parseInt(process.env.PARALLEL_SCENE_CONCURRENCY ?? '', 10);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, 10);
}

/** Legacy media requests may use only this deployment's capability models. */
function resolveManagedMediaModel(
  section: 'tts' | 'asr' | 'image' | 'video' | 'webSearch',
  providerId: string,
  clientModel?: string,
): string | undefined {
  clientModel = clientModel?.trim() || undefined;
  const entry = serverEntry(section, providerId);
  const id = presetIdFor(section as SlotCapability, providerId);
  if (!entry?.apiKey || !selectsUpstreamModel(id, section)) return clientModel;
  const deployment = deploymentConfig();
  if (!deployment.legacy) throw new ModelAuthorizationError();
  const config = deployment.layer?.config;
  const model = clientModel ?? deploymentAuthorizedModels(config, id, section)[0];
  if (model !== undefined) assertDeploymentModelAuthorized(config, id, model, section);
  else if (clientModel !== undefined || deploymentDefaultModel(id, section))
    throw new ModelAuthorizationError();
  return model;
}
