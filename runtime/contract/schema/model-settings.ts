/**
 * The `model-settings` resource: the providers an owner can use and which one
 * serves which slot (language model, speech, images and so on). One per owner.
 * A key goes in and never comes out.
 */
import { Type, type Static } from 'typebox';

const Id = Type.String({ minLength: 1, maxLength: 128 });

export const ProviderCapability = Type.Union([
  Type.Literal('chat'),
  Type.Literal('tts'),
  Type.Literal('asr'),
  Type.Literal('image'),
  Type.Literal('video'),
  Type.Literal('webSearch'),
  Type.Literal('webFetch'),
  Type.Literal('document'),
]);
export type ProviderCapability = Static<typeof ProviderCapability>;

export const SlotAssignment = Type.Union(
  [
    Type.String({ minLength: 1 }),
    Type.Null(),
    Type.Record(Type.String(), Type.Unknown(), {
      description: 'With settings of its own, as `slots` of openmaic.yml has it.',
    }),
  ],
  { description: '`provider:model`, a provider alone for its default model, or null for off.' },
);
export type SlotAssignment = Static<typeof SlotAssignment>;

export const ConfiguredVoice = Type.Object({
  id: Type.String(),
  name: Type.String(),
  language: Type.Optional(Type.String()),
  gender: Type.Optional(
    Type.Union([Type.Literal('male'), Type.Literal('female'), Type.Literal('neutral')]),
  ),
});
export type ConfiguredVoice = Static<typeof ConfiguredVoice>;

const CatalogueModel = Type.Object({
  id: Type.String(),
  name: Type.String(),
  capabilities: Type.Optional(
    Type.Object({
      streaming: Type.Optional(Type.Boolean()),
      tools: Type.Optional(Type.Boolean()),
      vision: Type.Optional(Type.Boolean()),
      thinking: Type.Optional(
        Type.Unknown({ description: 'Which thinking controls the model has.' }),
      ),
    }),
  ),
  contextWindow: Type.Optional(Type.Number()),
  outputWindow: Type.Optional(Type.Number()),
});

const CapabilityModels = Type.Record(
  Type.String(),
  Type.Object({
    models: Type.Array(CatalogueModel),
    registryId: Type.Optional(Type.String()),
  }),
  { description: 'What it offers, by capability, with the models to pick from.' },
);

const PresetKind = Type.Union([Type.Literal('single'), Type.Literal('token-plan')]);
const Source = Type.Union([Type.Literal('deployment'), Type.Literal('workspace')], {
  description: 'Who declares it. A provider of the deployment is read-only.',
});
const Options = Type.Record(
  Type.String(),
  Type.Union([Type.String(), Type.Number(), Type.Boolean()]),
);

export const ProviderPresetView = Type.Object({
  id: Type.String(),
  name: Type.String(),
  kind: PresetKind,
  capabilities: CapabilityModels,
  requiresBaseUrl: Type.Boolean(),
  customEndpoint: Type.Boolean({ description: 'Whether it can have a base URL of its own.' }),
  regionalEndpoint: Type.Optional(
    Type.String({ description: 'The only endpoint it takes, with `<region>` for the region.' }),
  ),
  supportsModelDiscovery: Type.Optional(
    Type.Literal(false, {
      description: 'False when its chat endpoint has no model list to fetch.',
    }),
  ),
  recommended: Type.Record(Type.String(), Type.String(), {
    description: 'Assignments the preset recommends, by slot.',
  }),
});
export type ProviderPresetView = Static<typeof ProviderPresetView>;

export const ConfiguredProvider = Type.Object({
  name: Type.Optional(Type.String()),
  id: Type.String(),
  preset: Type.String(),
  presetName: Type.String(),
  presetKind: PresetKind,
  source: Source,
  accountPlan: Type.Optional(
    Type.String({ description: 'The plan whose models `listPlanModels` answers.' }),
  ),
  baseUrl: Type.Optional(Type.String()),
  models: Type.Optional(Type.Array(Type.String())),
  modelContextWindows: Type.Optional(Type.Record(Type.String(), Type.Number())),
  modelVision: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
  options: Type.Optional(Options),
  voices: Type.Optional(Type.Array(ConfiguredVoice)),
  cloneTarget: Type.Optional(
    Type.String({ description: 'The model its cloned voices have to be made for.' }),
  ),
  capabilities: CapabilityModels,
  unsupportedCapabilities: Type.Optional(
    Type.Array(ProviderCapability, {
      description: 'What the account behind the key does not have, as its vendor reported.',
    }),
  ),
  key: Type.Optional(
    Type.Object(
      {
        set: Type.Boolean(),
        mask: Type.Optional(Type.String()),
        unreadable: Type.Optional(Type.Boolean()),
      },
      { description: 'Only on a provider of the owner. Never the key itself.' },
    ),
  ),
});
export type ConfiguredProvider = Static<typeof ConfiguredProvider>;

const SlotTarget = {
  providerId: Type.String(),
  providerSource: Source,
  catalogue: Type.Optional(Type.Literal(false)),
  presetId: Type.String(),
  registryId: Type.String(),
  baseUrl: Type.Optional(Type.String()),
  options: Type.Optional(Options),
  voices: Type.Optional(Type.Array(ConfiguredVoice)),
  modelId: Type.Optional(Type.String()),
  declaredContextWindow: Type.Optional(Type.Number()),
  declaredVision: Type.Optional(Type.Boolean()),
};

const SlotSource = Type.Union([
  Type.Literal('default'),
  Type.Literal('workspace'),
  Type.Literal('locked'),
]);

export const ModelSlot = Type.Object({
  slot: Type.String(),
  parent: Type.Union([Type.String(), Type.Null()], {
    description: 'The slot it follows while it has no assignment.',
  }),
  capability: ProviderCapability,
  configOnly: Type.Boolean(),
  locked: Type.Boolean({ description: 'Fixed by the deployment.' }),
  source: Type.Union([
    Type.Object({
      kind: Type.Union([
        Type.Literal('default'),
        Type.Literal('workspace'),
        Type.Literal('locked'),
        Type.Literal('unconfigured'),
      ]),
    }),
    Type.Object({ kind: Type.Literal('inherited'), from: Type.String() }),
  ]),
  assignment: Type.Optional(SlotAssignment),
  serverDefault: Type.Optional(SlotAssignment),
  effective: Type.Union(
    [
      Type.Object({
        status: Type.Literal('assigned'),
        resolvedAt: Type.String(),
        source: SlotSource,
        requirements: Type.Unknown(),
        ...SlotTarget,
        fallback: Type.Optional(Type.Object(SlotTarget)),
      }),
      Type.Object({
        status: Type.Literal('disabled'),
        resolvedAt: Type.String(),
        source: SlotSource,
      }),
      Type.Object({ status: Type.Literal('unassigned') }),
      Type.Object({ status: Type.Literal('invalid'), message: Type.String() }),
    ],
    { description: 'What a call that needs the slot uses.' },
  ),
});
export type ModelSlot = Static<typeof ModelSlot>;

export const ModelSettings = Type.Object({
  seq: Type.Integer({ minimum: 0, description: '0: the owner has not saved any settings yet.' }),
  allowUserKeys: Type.Boolean({
    description: 'False: the owner chooses among the providers of the deployment.',
  }),
  presets: Type.Array(ProviderPresetView, {
    description: 'What a provider can be added from.',
  }),
  providers: Type.Array(ConfiguredProvider),
  slots: Type.Array(ModelSlot),
  webFetchProviders: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        name: Type.String(),
        nameKey: Type.Optional(Type.String()),
        icon: Type.Optional(Type.String()),
        requiresApiKey: Type.Boolean(),
        credentialPresets: Type.Optional(Type.Array(Type.String())),
      }),
    ),
  ),
});
export type ModelSettings = Static<typeof ModelSettings>;

export const ModelSettingsChange = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('slots'),
      set: Type.Optional(Type.Record(Type.String(), SlotAssignment)),
      clear: Type.Optional(
        Type.Array(Id, { description: 'Slots that lose the assignment of the owner.' }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('provider'),
      name: Type.Optional(Type.String({ minLength: 1 })),
      id: Id,
      preset: Id,
      apiKey: Type.Optional(
        Type.String({
          writeOnly: true,
          description: 'Left out: the stored key stays. Empty: it is removed.',
        }),
      ),
      baseUrl: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
      models: Type.Optional(Type.Union([Type.Array(Type.String({ minLength: 1 })), Type.Null()])),
      modelContextWindows: Type.Optional(
        Type.Union([Type.Record(Type.String(), Type.Integer({ minimum: 1 })), Type.Null()]),
      ),
      modelVision: Type.Optional(
        Type.Union([Type.Record(Type.String(), Type.Boolean()), Type.Null()]),
      ),
    },
    {
      additionalProperties: false,
      description: 'Adds the provider or changes it. What is left out stays; null removes it.',
    },
  ),
  Type.Object({ kind: Type.Literal('remove-provider'), id: Id }, { additionalProperties: false }),
]);
export type ModelSettingsChange = Static<typeof ModelSettingsChange>;

export const UpdateModelSettingsBody = Type.Object(
  {
    expectedSeq: Type.Integer({
      minimum: 0,
      description: 'The `seq` of the settings the change was worked out from.',
    }),
    change: ModelSettingsChange,
  },
  { additionalProperties: false },
);
export type UpdateModelSettingsBody = Static<typeof UpdateModelSettingsBody>;

/** A configured provider, by its id in the model settings. */
export const ProviderId = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$' });

export const ProviderModels = Type.Object({
  models: Type.Array(Type.Object({ id: Type.String(), ownedBy: Type.Optional(Type.String()) })),
  total: Type.Integer({ minimum: 0 }),
  filtered: Type.Integer({
    minimum: 0,
    description: 'How many were left out because they are not language models.',
  }),
});
export type ProviderModels = Static<typeof ProviderModels>;

export const CheckProviderBody = Type.Object(
  {
    capability: Type.Union(
      [
        Type.Literal('chat'),
        Type.Literal('image'),
        Type.Literal('video'),
        Type.Literal('document'),
      ],
      { description: 'Speech is checked by using it: see `synthesizeSpeech` and `transcribe`.' },
    ),
    model: Type.Optional(Type.String({ minLength: 1, description: 'Required for `chat`.' })),
  },
  { additionalProperties: false },
);
export type CheckProviderBody = Static<typeof CheckProviderBody>;

export const ProviderCheck = Type.Object({
  message: Type.String({ description: 'English, for diagnosis.' }),
  reply: Type.Optional(Type.String({ description: 'What a language model answered.' })),
});
export type ProviderCheck = Static<typeof ProviderCheck>;

export const PlanQuota = Type.Union(
  [
    Type.Object({
      status: Type.Literal('available'),
      windows: Type.Array(
        Type.Object({
          category: Type.Optional(Type.String()),
          period: Type.Union([Type.Literal('hours'), Type.Literal('week'), Type.Literal('month')]),
          hours: Type.Optional(Type.Number()),
          remainingPercent: Type.Optional(Type.Number()),
          used: Type.Optional(Type.Number()),
          total: Type.Optional(Type.Number()),
          unlimited: Type.Optional(Type.Boolean()),
          resetsAt: Type.Optional(Type.String({ description: 'ISO 8601.' })),
        }),
      ),
      balances: Type.Array(
        Type.Object({
          currency: Type.String(),
          amount: Type.String({ description: 'A decimal number, as the vendor writes it.' }),
        }),
      ),
    }),
    Type.Object({
      status: Type.Literal('credits'),
      week: Type.Object({
        remaining: Type.String(),
        limit: Type.String(),
        resetsAt: Type.Optional(Type.String({ description: 'ISO 8601.' })),
      }),
      extra: Type.Optional(Type.String()),
    }),
    Type.Object({
      status: Type.Union([
        Type.Literal('no-subscription'),
        Type.Literal('expired'),
        Type.Literal('unavailable'),
      ]),
    }),
  ],
  { description: 'What is left of the plan behind a provider, as its vendor reports it.' },
);
export type PlanQuota = Static<typeof PlanQuota>;
