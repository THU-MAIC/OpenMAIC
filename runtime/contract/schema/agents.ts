/** The `agents` resource: the teachers and classmates an owner can put into a course. */
import { Type, type Static } from 'typebox';

export const AgentId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' });

/** The largest agent the limits below allow, escaped as JSON. */
export const AGENT_BODY_BYTES = 257 * 1024;

const VoiceConfig = Type.Object(
  {
    providerId: Type.String({ minLength: 1, maxLength: 64 }),
    modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    voiceId: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

const VoiceDesign = Type.Object(
  {
    identity: Type.String({ maxLength: 500 }),
    texture: Type.String({ maxLength: 500 }),
    delivery: Type.String({ maxLength: 500 }),
    gender: Type.Optional(Type.Union([Type.Literal('male'), Type.Literal('female')])),
  },
  { additionalProperties: false },
);

const agentFields = {
  name: Type.String({ minLength: 1, maxLength: 200 }),
  role: Type.String({ minLength: 1, maxLength: 64 }),
  persona: Type.String({ maxLength: 32_000 }),
  avatar: Type.String({ maxLength: 2048 }),
  color: Type.String({ maxLength: 64 }),
  allowedActions: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
  priority: Type.Number({ minimum: 0, maximum: 100 }),
  voiceConfig: Type.Optional(VoiceConfig),
  voiceDesign: Type.Optional(VoiceDesign),
};

export const UpdateAgentBody = Type.Object(agentFields, {
  additionalProperties: false,
  description: 'All of the agent: a field that is left out is removed.',
});
export type UpdateAgentBody = Static<typeof UpdateAgentBody>;

export const CreateAgentBody = Type.Object(
  { id: AgentId, ...agentFields },
  { additionalProperties: false },
);
export type CreateAgentBody = Static<typeof CreateAgentBody>;

export const Agent = Type.Object({
  id: Type.String(),
  ...agentFields,
  isDefault: Type.Boolean({ description: 'Built in: it cannot be changed or deleted.' }),
  createdAt: Type.String({ description: 'ISO 8601.' }),
  updatedAt: Type.String({ description: 'ISO 8601.' }),
});
export type Agent = Static<typeof Agent>;

export const AgentList = Type.Object({
  agents: Type.Array(Agent, { description: 'The built-in ones first.' }),
});
export type AgentList = Static<typeof AgentList>;
