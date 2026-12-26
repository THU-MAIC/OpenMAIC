/**
 * The `preferences` resource: how the owner likes courses made, spoken and
 * played, on every device. The layout and the volume belong to a device and are
 * not in it. One per owner; an owner that several people share (`shared`) has
 * none, as for the profile.
 */
import { Type, type Static } from 'typebox';

const VoiceId = Type.String({ minLength: 1, maxLength: 256 });
const AgentKey = Type.String({ minLength: 1, maxLength: 256 });
const Speed = Type.Number({ minimum: 0.25, maximum: 4 });

const voice = {
  providerId: Type.String({ minLength: 1, maxLength: 256 }),
  modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  voiceId: VoiceId,
};

const Narrator = Type.Object(
  {
    ...voice,
    account: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 256,
        description: 'The account a private voice was chosen from.',
      }),
    ),
  },
  { description: 'Who narrates, while the speech slot names this provider.' },
);

/** What the owner chose; what they never chose is absent and the client's default. */
const choices = {
  speechSpeed: Type.Optional(Speed),
  speechInputLanguage: Type.Optional(
    Type.String({ maxLength: 35, description: 'Empty: detected, or the language of the app.' }),
  ),
  reviewOutline: Type.Optional(
    Type.Boolean({ description: 'Stop at the outline of a new course.' }),
  ),
  autoConfirmAnswer: Type.Optional(
    Type.Boolean({ description: 'Take the answer the agent recommends after a countdown.' }),
  ),
  autoPlayLecture: Type.Optional(Type.Boolean()),
  playbackSpeed: Type.Optional(Speed),
  agentMode: Type.Optional(Type.Union([Type.Literal('preset'), Type.Literal('auto')])),
  agentIds: Type.Optional(
    Type.Array(AgentKey, {
      maxItems: 50,
      description: 'Who teaches a new course in the `preset` mode.',
    }),
  ),
  autoAgentCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  agentVoices: Type.Optional(
    Type.Array(Type.Object({ agentId: AgentKey, ...voice }), {
      maxItems: 500,
      description: 'The voices the owner chose for agents, one per agent.',
    }),
  ),
};

export const Preferences = Type.Object({
  seq: Type.Integer({ minimum: 0, description: '0: the owner has not saved any yet.' }),
  voice: Type.Optional(Narrator),
  ...choices,
});
export type Preferences = Static<typeof Preferences>;

export const UpdatePreferencesBody = Type.Object(
  {
    expectedSeq: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: 'Refuse the change when the preferences are not at this `seq`.',
      }),
    ),
    voice: Type.Optional(
      Type.Union([Narrator, Type.Null()], { description: 'Null removes the chosen voice.' }),
    ),
    ...choices,
  },
  {
    additionalProperties: false,
    description: 'What is left out stays as it is; a list replaces the whole list.',
  },
);
export type UpdatePreferencesBody = Static<typeof UpdatePreferencesBody>;
