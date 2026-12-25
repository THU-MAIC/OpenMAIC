/**
 * `openmaic.yml`: the operator's model configuration (RFC #1701, tracked in
 * #1725).
 *
 * The file declares providers, the server's default assignments (`slots`),
 * which slots are fixed for everyone (`lock`, each with its whole subtree) and
 * whether users may add providers of their own (`allowUserKeys`). Users may
 * change any slot that is not locked in the web UI. Secrets stay in the
 * environment and are referenced as `${VAR}`.
 *
 * This module only reads and validates the file; an invalid file refuses to
 * start the server (see `validateModelConfiguration`, called from
 * instrumentation).
 */
import { DEFAULT_WEB_FETCH_PROVIDER } from '@/lib/web-fetch/registry';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { Type, type Static, type StaticDecode, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { sandboxConfigurationSchema } from '@/lib/sandbox/config-schema';
import {
  getSlot,
  isSlotId,
  slotRefusesThinkingEffort,
  type SlotCapability,
  type SlotId,
} from '@/lib/config/model-slots';
import { getProviderPreset } from '@/lib/config/provider-presets';
import { deploymentAuthorizedModels } from './model-authorization';
import { retiredPresetReason } from '@/lib/config/preset-ids';
import { VALID_LEVELS, VALID_MODES } from '@/lib/server/model-routes';
import { THINKING_EFFORTS } from '@/lib/types/provider';
import {
  integer,
  list,
  parseSchema,
  record,
  text,
  withFieldIssues,
  type SchemaResult,
} from '@/lib/utils/typebox';

export const DEFAULT_MODEL_CONFIG_FILE = 'openmaic.yml';

/** The environment variables `${VAR}` references are read from. */
export type ConfigEnv = Readonly<Record<string, string | undefined>>;

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/**
 * `providerId:modelId`, or `providerId` alone for the provider's default model
 * (search and document providers mostly have no model to pick). The model id
 * may itself contain colons.
 */
const MODEL_REF = /^([a-z0-9][a-z0-9-]{0,62})(?::(.+))?$/;
const ENV_REF = /\$\{([^}]*)\}/g;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A `${` with no closing brace, checked on the text as written. */
const UNCLOSED_ENV_REF = /\$\{[^}]*$/;

const closed = { additionalProperties: false } as const;
const nonEmptyText = text({ min: 1 });
const positiveInteger = integer({ above: 0 });

const thinkingSchema = Type.Object(
  {
    mode: Type.Optional(Type.Enum(VALID_MODES)),
    effort: Type.Optional(Type.Enum(THINKING_EFFORTS)),
    level: Type.Optional(Type.Enum(VALID_LEVELS)),
    enabled: Type.Optional(Type.Boolean()),
    budgetTokens: Type.Optional(positiveInteger),
    excludeReasoningOutput: Type.Optional(Type.Boolean()),
  },
  closed,
);

const normalizeRef = (ref: string) => {
  const { providerId, modelId } = parseModelRef(ref);
  return modelId === undefined ? providerId : `${providerId}:${modelId.trim()}`;
};
const wellFormedRef = Type.Refine(
  Type.String(),
  (ref) => MODEL_REF.test(ref),
  () => 'expected "providerId:modelId" (or "providerId" for its default model)',
);
const modelRef = Type.Decode(
  Type.Refine(
    wellFormedRef,
    (ref) => !MODEL_REF.test(ref) || MODEL_REF.test(normalizeRef(ref)),
    () => 'model id must not be blank',
  ),
  normalizeRef,
);

const assignmentObjectSchema = Type.Object(
  {
    model: modelRef,
    thinking: Type.Optional(thinkingSchema),
    fallback: Type.Optional(modelRef),
    /** Agent driver only: transport dialect (for example openai-completions). */
    api: Type.Optional(nonEmptyText),
    /** Agent driver only: context window to assume for compaction. */
    contextWindow: Type.Optional(positiveInteger),
  },
  closed,
);

export type SlotAssignment = null | string | StaticDecode<typeof assignmentObjectSchema>;

function parseAssignment(value: unknown): SchemaResult<SlotAssignment> {
  if (value === null) return { success: true, data: null };
  if (typeof value === 'string') return parseSchema(modelRef, value);
  if (isPlainMapping(value)) return parseSchema(assignmentObjectSchema, value);
  const message = 'expected null, "providerId:modelId" or a mapping';
  return { success: false, issues: [{ path: [], message }] };
}

/**
 * An assignment is `null`, a model reference, or an object. The shape is
 * chosen from the value's type before validating, rather than with a union, so
 * a mistake inside the object is reported at its own path (for example
 * `slots.llm.thinking.mode`) instead of as "invalid input" on the slot.
 */
const assignmentSchema = Type.Decode(
  withFieldIssues(Type.Unknown(), (value) => {
    const result = parseAssignment(value);
    return result.success ? [] : result.issues;
  }),
  (value) => {
    const result = parseAssignment(value);
    return result.success ? result.data : null;
  },
);

/**
 * A provider's non-secret options: short names, scalar values. They are shown
 * in the settings view, so a name that sounds like a credential is refused:
 * credentials belong in `apiKey` or `credentials`.
 */
const providerOptionsSchema = record(
  Type.Union([text({ max: 1024 }), Type.Number(), Type.Boolean()]),
  (name) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) && !/key|secret|token|password/i.test(name),
);

export type ProviderOptions = Static<typeof providerOptionsSchema>;

const SLOT_CAPABILITIES = [
  'chat',
  'tts',
  'asr',
  'image',
  'video',
  'webSearch',
  'webFetch',
  'document',
] as const satisfies readonly SlotCapability[];

const providerVoicesSchema = Type.Refine(
  list(
    Type.Object(
      {
        id: Type.Refine(
          text({ trim: true, min: 1, max: 256 }),
          (id) => !id.includes('::'),
          () => 'voice id must not contain the roster binding delimiter ::',
        ),
        name: text({ trim: true, min: 1, max: 256 }),
        language: Type.Optional(text({ trim: true, min: 1, max: 64 })),
        gender: Type.Optional(Type.Enum(['male', 'female', 'neutral'])),
      },
      closed,
    ),
    { min: 1, max: 1000 },
  ),
  (voices) => new Set(voices.map((voice) => voice.id.trim())).size === voices.length,
  () => 'voice ids must be unique',
);

const modelEntrySchema = Type.Union([
  text({ trim: true, min: 1 }),
  Type.Object(
    {
      id: text({ trim: true, min: 1 }),
      vision: Type.Optional(Type.Boolean()),
    },
    closed,
  ),
]);

const url = Type.Decode(
  Type.Refine(
    Type.String(),
    (value) => URL.canParse(value.trim()),
    () => 'Invalid URL',
  ),
  (value) => value.trim(),
);

/** A map whose keys are model ids: they are trimmed like the ids in `models`. */
const byModel = <T extends TSchema>(values: T) =>
  Type.Decode(
    record(values, (id) => id.trim().length > 0),
    (map) =>
      Object.fromEntries(
        Object.entries(map)
          .map(([id, value]) => [id.trim(), value] as const)
          .filter(([id]) => id !== '__proto__'),
      ),
  );

const rawProviderSchema = Type.Object(
  {
    preset: nonEmptyText,
    apiKey: Type.Optional(nonEmptyText),
    baseUrl: Type.Optional(url),
    models: Type.Optional(list(modelEntrySchema, { min: 1 })),
    /**
     * Context windows the configuration declares for chat models the built-in
     * catalogue does not describe (or, for a preset that distrusts the
     * catalogue, describes only by a name collision). Catalogue metadata still
     * wins for a provider the catalogue covers. Applied by compaction and the
     * context budget check, never sent on the wire.
     */
    modelContextWindows: Type.Optional(byModel(positiveInteger)),
    /**
     * Opt-in vision capability flags declared for chat models the built-in
     * catalogue does not describe (or, for a preset that distrusts the
     * catalogue, describes only by a name collision). Catalogue metadata still
     * wins when the catalogue knows the model; unknown stays unsupported.
     * Also populated from `{ id, vision }` entries in `models`.
     */
    modelVision: Type.Optional(byModel(Type.Boolean())),
    /** HTTP proxy for this provider's requests. */
    proxy: Type.Optional(url),
    /** Multi-part credentials for vendors that do not use a single key. */
    credentials: Type.Optional(record(nonEmptyText, (name) => name.length > 0)),
    /**
     * Provider-specific settings that are not secret (a VoxCPM `backend`, for
     * example): passed to the provider's adapter as its options. Shown in the
     * settings view, so never a place for a key.
     */
    options: Type.Optional(providerOptionsSchema),
    voices: Type.Optional(providerVoicesSchema),
    /**
     * Capabilities of its preset the account behind the key does not have,
     * as the plan's vendor reported when the key was saved (a token plan tier
     * without video, for example). The provider does not offer them.
     */
    unsupportedCapabilities: Type.Optional(list(Type.Enum(SLOT_CAPABILITIES), { min: 1 })),
  },
  closed,
);

type RawProvider = StaticDecode<typeof rawProviderSchema>;

/** The vision flags of `modelVision` and of the `models` entries together, or the entry that disagrees. */
function declaredVision({ models = [], modelVision = {} }: RawProvider): {
  vision: Map<string, boolean>;
  conflictAt?: number;
} {
  const vision = new Map(Object.entries(modelVision));
  for (const [index, entry] of models.entries()) {
    if (typeof entry === 'string' || entry.vision === undefined) continue;
    const declared = vision.get(entry.id);
    if (declared !== undefined && declared !== entry.vision) return { vision, conflictAt: index };
    vision.set(entry.id, entry.vision);
  }
  return { vision };
}

export const providerSchema = Type.Decode(
  withFieldIssues(rawProviderSchema, (provider) => {
    const { conflictAt } = declaredVision(provider);
    if (conflictAt === undefined) return [];
    return [
      {
        path: ['models', conflictAt, 'vision'],
        message: 'conflicting vision declaration for this model',
      },
    ];
  }),
  (provider) => {
    const { models, modelVision: _modelVision, ...rest } = provider;
    const { vision } = declaredVision(provider);
    return {
      ...rest,
      ...(models
        ? { models: models.map((entry) => (typeof entry === 'string' ? entry : entry.id)) }
        : {}),
      ...(vision.size ? { modelVision: Object.fromEntries(vision) } : {}),
    };
  },
);

/** What `lock` names: the slots fixed for everyone with their subtrees, or every slot. */
const lockedSlots = Type.Union([Type.Literal('all'), Type.Array(Type.String())]);
const lockSchema = Type.Refine(
  Type.Unsafe<Static<typeof lockedSlots>>(Type.Unknown()),
  (value) => Check(lockedSlots, value),
  () => 'expected "all" or a list of slots',
);

const fileSchema = Type.Object(
  {
    providers: Type.Optional(record(providerSchema, (id) => PROVIDER_ID.test(id))),
    /** The server's defaults: users may change them unless `lock` names them. */
    slots: Type.Optional(record(assignmentSchema)),
    sandbox: Type.Optional(sandboxConfigurationSchema),
    lock: Type.Optional(lockSchema),
    /** Whether users may add providers, keys and token plans of their own (default true). */
    allowUserKeys: Type.Optional(Type.Boolean()),
    // Never accepted: reported with the key that replaced it.
    policy: Type.Optional(
      Type.Refine(
        Type.Unsafe<undefined>(Type.Unknown()),
        () => false,
        () =>
          'policy is not a setting; use the top-level allowUserKeys (allowUserKeys: false keeps users from adding providers)',
      ),
    ),
  },
  closed,
);

export type ModelConfigFile = StaticDecode<typeof fileSchema>;

export class ModelConfigError extends Error {
  constructor(
    readonly file: string,
    readonly issues: readonly string[],
  ) {
    super(
      `Invalid model configuration in ${file}:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`,
    );
    this.name = 'ModelConfigError';
  }
}

function formatPath(segments: readonly PropertyKey[]): string {
  return segments.length ? segments.map(String).join('.') : '(root)';
}

function isPlainMapping(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Replaces `${VAR}` in every string value; unset or empty variables are errors.
 * Only plain mappings and arrays are walked. Any other object YAML can produce
 * (an unquoted timestamp becomes a Date) is refused here: the schema would
 * otherwise accept it as an empty object. The placeholder syntax is checked
 * on the text as written, never on substituted secrets.
 */
function interpolate(
  value: unknown,
  env: ConfigEnv,
  at: PropertyKey[],
  issues: string[],
  secretPaths: Set<string>,
  ancestors: Set<object> = new Set(),
): unknown {
  if (typeof value === 'string') {
    if (value.includes('${')) secretPaths.add(formatPath(at));
    if (UNCLOSED_ENV_REF.test(value)) {
      issues.push(`${formatPath(at)}: "\${" has no closing "}"`);
    }
    return value.replace(ENV_REF, (_match, name: string) => {
      if (!ENV_NAME.test(name)) {
        issues.push(`${formatPath(at)}: "\${${name}}" is not a valid environment variable name`);
        return '';
      }
      // Own, non-empty string values only: `${constructor}` is not a variable.
      const resolved = Object.hasOwn(env, name) ? env[name] : undefined;
      if (typeof resolved !== 'string' || resolved === '') {
        issues.push(`${formatPath(at)}: environment variable ${name} is not set`);
        return '';
      }
      return resolved;
    });
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !isPlainMapping(value)
  ) {
    // YAML turns an unquoted timestamp into a Date; nothing in the file is one.
    issues.push(`${formatPath(at)}: unsupported YAML value; quote it to use it as text`);
    return undefined;
  }
  if (!Array.isArray(value) && !isPlainMapping(value)) return value;
  if (ancestors.has(value)) {
    issues.push(`${formatPath(at)}: a YAML alias refers back to itself`);
    return undefined;
  }
  ancestors.add(value);
  const result = Array.isArray(value)
    ? value.map((item, index) =>
        interpolate(item, env, [...at, index], issues, secretPaths, ancestors),
      )
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          interpolate(item, env, [...at, key], issues, secretPaths, ancestors),
        ]),
      );
  ancestors.delete(value);
  return result;
}

/** Splits a validated `providerId:modelId` reference; the model id may contain colons. */
export function parseModelRef(ref: string): { providerId: string; modelId?: string } {
  const match = MODEL_REF.exec(ref);
  // The value is not echoed: a misplaced key is a common reason it is malformed.
  if (!match) throw new Error('Invalid model reference: expected "providerId:modelId"');
  return match[2] === undefined
    ? { providerId: match[1] }
    : { providerId: match[1], modelId: match[2] };
}

/**
 * The problem with an assignment that sets a thinking effort on a slot that
 * may not carry one (the agent: its tool calls cannot be combined with a
 * reasoning effort on every transport), else undefined. Checked for
 * openmaic.yml at load and for a workspace change when it is saved.
 */
export function thinkingEffortIssue(slot: SlotId, assignment: SlotAssignment): string | undefined {
  if (!assignment || typeof assignment === 'string') return undefined;
  if (assignment.thinking?.effort === undefined || !slotRefusesThinkingEffort(slot)) {
    return undefined;
  }
  return (
    `slots.${slot}.thinking.effort: the ${slot} slot cannot set a thinking effort, because its ` +
    'tool calls cannot be combined with a reasoning effort; set thinking.mode instead'
  );
}

/**
 * Checks that need the whole file: presets, provider references and what
 * `lock` names. They run
 * only on a file that passed the schema, so they never see a half-valid value.
 * Values that came from `${VAR}` are never printed.
 */
function crossCheck(
  config: ModelConfigFile,
  secretPaths: ReadonlySet<string>,
  issues: string[],
): void {
  const providers = config.providers ?? {};
  const shown = (value: string, at: string) =>
    secretPaths.has(at) ? '(value from an environment variable)' : `"${value}"`;

  for (const [id, provider] of Object.entries(providers)) {
    const at = `providers.${id}.preset`;
    const preset = getProviderPreset(provider.preset);
    if (!preset) {
      // A retired preset does not stop the server: the deployment layer
      // leaves the provider unused and says so (deployment-layer.ts).
      if (!retiredPresetReason(provider.preset)) {
        issues.push(`${at}: unknown preset ${shown(provider.preset, at)}`);
      }
      continue;
    }
    if (provider.voices && !preset.capabilities.tts) {
      issues.push(`providers.${id}.voices: only TTS presets support a voice catalogue`);
    }
    if (provider.options?.defaultVoice !== undefined) {
      if (!provider.voices) {
        issues.push(`providers.${id}.voices: required when options.defaultVoice is configured`);
      }
      const voice = provider.options.defaultVoice;
      if (typeof voice !== 'string' || !voice.trim()) {
        issues.push(`providers.${id}.options.defaultVoice: must be a nonblank string`);
      } else if (provider.voices && !provider.voices.some((entry) => entry.id === voice.trim())) {
        issues.push(
          `providers.${id}.options.defaultVoice: must name a voice in the configured voices list`,
        );
      }
    }
    if (preset.requiresBaseUrl && !provider.baseUrl) {
      issues.push(`providers.${id}.baseUrl: preset "${preset.id}" needs a baseUrl`);
    }
    const declared = provider.modelContextWindows;
    if (declared && Object.keys(declared).length) {
      const windowsAt = `providers.${id}.modelContextWindows`;
      if (!preset.capabilities.chat) {
        issues.push(`${windowsAt}: only chat providers support declared context windows`);
      } else {
        // A declared window applies to a model the provider serves: pinned in
        // its model list or referenced from a chat slot. Anything else is
        // configuration that can never take effect.
        const served = new Set(deploymentAuthorizedModels(config, id, 'chat'));
        for (const modelId of Object.keys(declared)) {
          if (!served.has(modelId)) {
            issues.push(
              `${windowsAt}: ${shown(modelId, windowsAt)} is not a chat model this ` +
                'provider serves; add it to models or reference it from a slot',
            );
          }
        }
      }
    }
    const declaredVision = provider.modelVision;
    if (declaredVision && Object.keys(declaredVision).length) {
      const visionAt = `providers.${id}.modelVision`;
      if (!preset.capabilities.chat) {
        issues.push(`${visionAt}: only chat providers support declared vision capabilities`);
      } else {
        const served = new Set(deploymentAuthorizedModels(config, id, 'chat'));
        for (const modelId of Object.keys(declaredVision)) {
          if (!served.has(modelId)) {
            issues.push(
              `${visionAt}: ${shown(modelId, visionAt)} is not a chat model this ` +
                'provider serves; add it to models or reference it from a slot',
            );
          }
        }
      }
    }
  }

  const covers = (ref: string, slot: SlotId, at: string) => {
    const { providerId, modelId } = parseModelRef(ref);
    if (modelId === undefined && getSlot(slot).capability === 'chat') {
      issues.push(`${at}: a chat model needs "providerId:modelId"`);
    }
    // Own keys only: `constructor` and friends are not declared providers.
    const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
    if (
      !provider &&
      getSlot(slot).capability === 'webFetch' &&
      providerId === DEFAULT_WEB_FETCH_PROVIDER.id
    )
      return;
    if (!provider) {
      issues.push(`${at}: provider ${shown(providerId, at)} is not declared under providers`);
      return;
    }
    const preset = getProviderPreset(provider.preset);
    const capability = getSlot(slot).capability;
    if (preset && !preset.capabilities[capability]) {
      issues.push(
        `${at}: provider ${shown(providerId, at)} (preset "${preset.id}") does not offer ${capability}`,
      );
    } else if (provider.unsupportedCapabilities?.includes(capability)) {
      issues.push(
        `${at}: provider ${shown(providerId, at)} does not offer ${capability} on its account's plan`,
      );
    }
  };

  if (Array.isArray(config.lock)) {
    const written = config.slots ?? {};
    config.lock.forEach((slot, index) => {
      const at = `lock.${index}`;
      if (slot === 'sandbox') return;
      if (!isSlotId(slot)) {
        issues.push(`${at}: unknown slot ${shown(slot, at)}`);
      } else if (!Object.hasOwn(written, slot)) {
        issues.push(
          `${at}: ${slot} is locked but not written under slots; give it its value there (null keeps it off)`,
        );
      }
    });
  }

  for (const [slot, assignment] of Object.entries(config.slots ?? {})) {
    if (!isSlotId(slot) || assignment === null) continue;
    const at = `slots.${slot}`;
    if (typeof assignment === 'string') {
      covers(assignment, slot, at);
      continue;
    }
    covers(assignment.model, slot, `${at}.model`);
    if (assignment.fallback) {
      // Only language-model calls retry on a fallback (resolve-slot.ts).
      if (getSlot(slot).capability !== 'chat') {
        issues.push(`${at}.fallback: only language model slots use a fallback`);
      } else {
        covers(assignment.fallback, slot, `${at}.fallback`);
      }
    }
    if (
      (assignment.api !== undefined || assignment.contextWindow !== undefined) &&
      slot !== 'agent'
    ) {
      issues.push(`${at}: api and contextWindow only apply to the agent slot`);
    }
    const effortIssue = thinkingEffortIssue(slot, assignment);
    if (effortIssue) issues.push(effortIssue);
  }
}

/**
 * Key checks on the document as written, before the schema: the schema's
 * record type silently drops a `__proto__` key, and it does not know slot ids.
 */
function checkKeys(document: Record<string, unknown>, issues: string[]): void {
  if (isPlainMapping(document.providers) && Object.hasOwn(document.providers, '__proto__')) {
    issues.push('providers.__proto__: invalid provider id');
  }
  if (isPlainMapping(document.slots)) {
    for (const slot of Object.keys(document.slots)) {
      if (!isSlotId(slot)) issues.push(`slots.${slot}: unknown slot`);
    }
  }
}

/**
 * The schema checks alone, on a value that is already an object: for stores
 * that hold the same shape as the file (the workspace configuration), where
 * there are no placeholders and references may point at another layer.
 */
export function checkModelConfigShape(value: unknown): {
  config?: ModelConfigFile;
  issues: string[];
} {
  if (!isPlainMapping(value)) return { issues: ['(root): expected a mapping'] };
  const issues: string[] = [];
  checkKeys(value, issues);
  const parsed = parseSchema(fileSchema, value);
  if (!parsed.success) {
    for (const issue of parsed.issues) issues.push(`${formatPath(issue.path)}: ${issue.message}`);
  }
  return parsed.success && !issues.length ? { config: parsed.data, issues } : { issues };
}

/** Parses and validates the text of a model configuration file. */
export function parseModelConfig(
  text: string,
  { file = DEFAULT_MODEL_CONFIG_FILE, env = process.env }: { file?: string; env?: ConfigEnv } = {},
): ModelConfigFile {
  let raw: unknown;
  try {
    raw = yaml.load(text);
  } catch (error) {
    // Position only: js-yaml's message and reason can quote source text,
    // which may be a literal key.
    const mark = (error as { mark?: { line: number; column: number } }).mark;
    const where = mark ? ` at line ${mark.line + 1}, column ${mark.column + 1}` : '';
    throw new ModelConfigError(file, [`not valid YAML${where}`]);
  }
  if (raw === undefined || raw === null) return {};

  // Phase 1: the document itself (placeholders, keys, schema). Any problem here
  // stops before the cross-checks, which only ever see a fully valid file.
  const issues: string[] = [];
  const secretPaths = new Set<string>();
  const interpolated = interpolate(raw, env, [], issues, secretPaths);
  if (interpolated === undefined) throw new ModelConfigError(file, issues);
  if (isPlainMapping(interpolated)) checkKeys(interpolated, issues);
  const parsed = parseSchema(fileSchema, interpolated);
  if (!parsed.success) {
    // A value whose placeholder already failed is reported once, not again
    // for being empty after substitution.
    const reported = new Set(issues.map((issue) => issue.slice(0, issue.indexOf(': '))));
    for (const issue of parsed.issues) {
      const at = formatPath(issue.path);
      if (!reported.has(at)) issues.push(`${at}: ${issue.message}`);
    }
  }
  if (issues.length || !parsed.success) throw new ModelConfigError(file, issues);

  // Phase 2: references between entries.
  crossCheck(parsed.data, secretPaths, issues);
  if (issues.length) throw new ModelConfigError(file, issues);
  return parsed.data;
}

/**
 * Reads the operator's model configuration. `OPENMAIC_CONFIG` names the file
 * explicitly and must then exist; otherwise `openmaic.yml` in the working
 * directory is used when present. Returns null when there is no file.
 */
export function loadModelConfigFile(
  env: ConfigEnv = process.env,
  cwd: string = process.cwd(),
): ModelConfigFile | null {
  const explicit = env.OPENMAIC_CONFIG?.trim();
  const file = path.resolve(cwd, explicit || DEFAULT_MODEL_CONFIG_FILE);
  if (!fs.existsSync(/* turbopackIgnore: true */ file)) {
    if (explicit)
      throw new ModelConfigError(file, ['OPENMAIC_CONFIG points at a file that does not exist']);
    return null;
  }
  return parseModelConfig(fs.readFileSync(/* turbopackIgnore: true */ file, 'utf-8'), {
    file,
    env,
  });
}

/** Boot check: an invalid configuration file stops the server. */
export function validateModelConfiguration(): void {
  loadModelConfigFile();
}
