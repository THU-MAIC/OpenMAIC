import { isDeepStrictEqual } from 'node:util';
import type { Queryable } from '@openmaic/storage/runtime/pg';
import { z } from 'zod';
import type { AppStage } from '@/lib/document-store/persistence-types';
import type { AppScene } from '@/lib/types/stage';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { getBuiltInAgent } from '@/lib/orchestration/registry/built-in';
import {
  getActionsForRole,
  ROLE_ACTIONS,
  WHITEBOARD_ACTIONS,
} from '@/lib/orchestration/registry/types';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import type { TransactionSource } from '@/lib/persistence/owner-transaction';
import { readOwnerAgents } from '@/lib/server/agents/store';
import { customAgentConfig } from '@/lib/server/agents/registry';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { TurnConflict, Unavailable, type Provider } from './turn-log';
import type { PreparedTurn } from './execute-turn';

// Stage validation does not check the embedded roster. Validate only the
// selected entry. A newly authored agent can have an empty persona.
const courseAgentSchema = z.object({
  name: z.string().regex(/\S/),
  role: z.string().regex(/\S/),
  persona: z.string(),
  avatar: z.string(),
  color: z.string(),
  priority: z.number().finite(),
});

const selectionSchema = z
  .object({
    sceneId: z.string().min(1),
    agents: z
      .array(
        z.object({ source: z.enum(['course', 'builtin', 'own']), id: z.string().min(1) }).strict(),
      )
      .min(1),
    language: z.string().min(1).optional(),
    // Opens a discussion authored on this scene instead of answering a question.
    discussionActionId: z.string().min(1).optional(),
  })
  .strict();
export type Selection = z.infer<typeof selectionSchema>;

export function selectionOf(value: unknown) {
  const parsed = selectionSchema.safeParse(value);
  if (
    !parsed.success ||
    new Set(parsed.data.agents.map((a) => a.id)).size !== parsed.data.agents.length
  )
    throw new Unavailable();
  return parsed.data;
}

// Both scene and stage writes advance this counter. Existing courses may predate it.
async function revision(db: Queryable, stageId: string, lock = false) {
  const { rows } = await db.query<{ rev: string }>(
    'SELECT rev FROM document_stage_revision WHERE stage_id=$1' + (lock ? ' FOR SHARE' : ''),
    [stageId],
  );
  return rows[0]?.rev ?? '0';
}

function roleActions(role: string) {
  return Object.hasOwn(ROLE_ACTIONS, role) ? getActionsForRole(role) : WHITEBOARD_ACTIONS;
}

// Topic, prompt and initiator come from the current course, never the client.
function sessionOf(
  scene: AppScene,
  agentIds: string[],
  actionId?: string,
): PreparedTurn['session'] {
  if (actionId === undefined) return { sessionType: 'qa' };
  const matches = (scene.actions ?? []).filter((a) => a?.id === actionId);
  const action = matches[0];
  if (
    matches.length !== 1 ||
    action.type !== 'discussion' ||
    typeof action.topic !== 'string' ||
    !action.topic.trim() ||
    (action.prompt !== undefined && typeof action.prompt !== 'string') ||
    (action.agentId !== undefined && !agentIds.includes(action.agentId))
  )
    throw new TurnConflict();
  return {
    sessionType: 'discussion',
    discussionTopic: action.topic,
    ...(action.prompt ? { discussionPrompt: action.prompt } : {}),
    ...(action.agentId ? { triggerAgentId: action.agentId } : {}),
  };
}

export async function prepareMaterial(
  provider: Provider,
  principal: OwnerPrincipal,
  stageId: string,
  selection: Selection,
) {
  const { pool } = provider;
  const { ownerId } = principal;
  const rev = await revision(pool, stageId);
  const document = await createOwnerBoundDocumentStore<AppScene, AppStage>({
    pool: pool as unknown as TransactionSource,
    ownerId,
    principal,
    validateScene: validateAppScene,
    validateStage: validateAppStage,
  }).loadDocument(stageId);
  if (!document) throw new Unavailable();
  // The course is readable. A selection that no longer matches it is a conflict.
  const scene = document.scenes.find((s) => s.id === selection.sceneId);
  if (!scene) throw new TurnConflict();
  const ids = selection.agents.filter((a) => a.source === 'own').map((a) => a.id);
  const own = await readOwnerAgents(pool, ownerId, ids);
  const agents = selection.agents.map(({ source, id }) => {
    if (source === 'course') {
      const roster = document.stage.generatedAgentConfigs;
      if (!Array.isArray(roster)) throw new TurnConflict();
      const matches = roster.filter((a) => a?.id === id);
      if (matches.length !== 1 || !courseAgentSchema.safeParse(matches[0]).success)
        throw new TurnConflict();
      const agent = matches[0];
      const actions = roleActions(agent.role);
      return { ...agent, allowedActions: [...actions] };
    }
    if (source === 'builtin') {
      const agent = getBuiltInAgent(id);
      if (!agent) throw new TurnConflict();
      return structuredClone(agent);
    }
    const stored = own.find((a) => a.agent.id === id);
    if (!stored) throw new TurnConflict();
    const agent = customAgentConfig(stored);
    const actions = roleActions(agent.role);
    return {
      ...agent,
      allowedActions: agent.allowedActions.filter((action) => actions.includes(action)),
    };
  });
  const session = sessionOf(
    scene,
    agents.map((a) => a.id),
    selection.discussionActionId,
  );
  return {
    material: { selection, document, scene, agents, session },
    async verify(tx: Queryable) {
      if ((await revision(tx, stageId, true)) !== rev) throw new TurnConflict();
      if (!ids.length) return;
      const locked = await tx.query(
        'SELECT agent_id FROM owner_agents WHERE owner_id=$1 AND agent_id=ANY($2::text[]) ORDER BY agent_id FOR SHARE',
        [ownerId, ids],
      );
      if (locked.rows.length !== ids.length) throw new TurnConflict();
      const current = await readOwnerAgents(tx, ownerId, ids);
      if (
        own.some(
          (a) =>
            !isDeepStrictEqual(
              a,
              current.find((b) => b.agent.id === a.agent.id),
            ),
        )
      )
        throw new TurnConflict();
    },
  };
}
export type Material = Awaited<ReturnType<typeof prepareMaterial>>['material'];
