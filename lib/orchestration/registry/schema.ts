/**
 * The shape of a custom agent as it is stored and sent: the browser checks an
 * agent with it before saving, and the server checks every create, update and
 * import with the same schema. Metadata (`createdAt`, `updatedAt`,
 * `isDefault`) is the server's, and generated agents (`isGenerated`,
 * `boundStageId`) belong to a course's roster, never to the registry, so none
 * of them is part of it.
 */
import { Type, type Static } from 'typebox';
import { voiceBindingSchema } from '@/lib/audio/voice-config-schema';
import { describeIssue, list, number, text, type SchemaIssue } from '@/lib/utils/typebox';

import type { AgentConfig } from './types';
import { isBuiltInAgentId } from './built-in';

/** Most custom agents one owner keeps. */
export const MAX_CUSTOM_AGENTS = 100;

/**
 * The most bytes one schema-valid agent takes as UTF-8 JSON: every string at
 * its length limit in characters that JSON escapes to six bytes (`\u0000`),
 * with the keys and punctuation. `tests/server/agents/agents-route.test.ts`
 * builds that agent and checks it fits.
 */
export const MAX_AGENT_JSON_BYTES = 256 * 1024;

/** Most agents one import request carries. */
export const MAX_IMPORT_BATCH_AGENTS = MAX_CUSTOM_AGENTS * 2;

/**
 * The largest import request body. The importer sends the agents in batches
 * under it (any single schema-valid agent fits many times over).
 */
export const MAX_IMPORT_BODY_BYTES = 8 * 1024 * 1024;

const voiceDesignSchema = Type.Object(
  {
    identity: text({ max: 500 }),
    texture: text({ max: 500 }),
    delivery: text({ max: 500 }),
    gender: Type.Optional(Type.Enum(['male', 'female'])),
  },
  { additionalProperties: false },
);

/** Everything of a custom agent but its id. */
export const customAgentFieldsSchema = Type.Object(
  {
    name: text({ min: 1, max: 200 }),
    role: text({ min: 1, max: 64 }),
    persona: text({ max: 32_000 }),
    avatar: text({ max: 2_048 }),
    color: text({ max: 64 }),
    allowedActions: list(text({ min: 1, max: 64 }), { max: 64 }),
    priority: number({ min: 0, max: 100 }),
    voiceConfig: Type.Optional(voiceBindingSchema),
    voiceDesign: Type.Optional(voiceDesignSchema),
  },
  { additionalProperties: false },
);

export const customAgentIdSchema = Type.Refine(
  Type.Refine(
    Type.String(),
    (id) => /^[A-Za-z0-9_-]{1,128}$/.test(id),
    () => 'an agent id is 1-128 letters, digits, "_" or "-"',
  ),
  (id) => !isBuiltInAgentId(id),
  () => 'ids starting with "default-" are for built-in agents',
);

export const customAgentSchema = Type.Object(
  { ...customAgentFieldsSchema.properties, id: customAgentIdSchema },
  { additionalProperties: false },
);

export type CustomAgentFields = Static<typeof customAgentFieldsSchema>;
export type CustomAgent = Static<typeof customAgentSchema>;

const FIELDS = [
  'id',
  'name',
  'role',
  'persona',
  'avatar',
  'color',
  'allowedActions',
  'priority',
] as const;

/**
 * The stored fields of an agent (an `AgentConfig`, or a record an earlier
 * build persisted), with everything else left out. Not validated: parse the
 * result with {@link customAgentSchema}.
 */
export function customAgentFields(agent: Partial<AgentConfig> | Record<string, unknown>) {
  const source = agent as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of FIELDS) if (source[key] !== undefined) picked[key] = source[key];
  const voiceConfig = source.voiceConfig as Record<string, unknown> | undefined;
  if (voiceConfig && typeof voiceConfig === 'object') {
    picked.voiceConfig = {
      providerId: voiceConfig.providerId,
      ...(voiceConfig.modelId !== undefined ? { modelId: voiceConfig.modelId } : {}),
      voiceId: voiceConfig.voiceId,
    };
  }
  const voiceDesign = source.voiceDesign as Record<string, unknown> | undefined;
  if (voiceDesign && typeof voiceDesign === 'object') {
    picked.voiceDesign = {
      identity: voiceDesign.identity,
      texture: voiceDesign.texture,
      delivery: voiceDesign.delivery,
      ...(voiceDesign.gender === 'male' || voiceDesign.gender === 'female'
        ? { gender: voiceDesign.gender }
        : {}),
    };
  }
  return picked;
}

/** The first issue of a refused agent, as one line. */
export function describeAgentIssue([issue]: readonly SchemaIssue[]): string {
  return issue ? describeIssue(issue) : 'invalid agent';
}
