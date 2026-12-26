/**
 * The `agents` resource: the built-in agents, from code, and the owner's own
 * (`lib/server/agents/**`).
 */
import { hostErrorCode } from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import {
  BuiltInAgentError,
  createAgentOnce,
  deleteAgentOnce,
  updateAgentOnce,
} from '@/lib/server/agents/keyed-commands';
import { listAgentsForOwner } from '@/lib/server/agents/registry';
import {
  OwnerAgentExistsError,
  OwnerAgentLimitError,
  OwnerAgentNotFoundError,
} from '@/lib/server/agents/store';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';

import { currentOwner, ownerCommand } from './owner-command';

function refusalOf(error: unknown): ErrorResult | undefined {
  if (error instanceof BuiltInAgentError) {
    return refuse(403, 'BUILT_IN_AGENT_READ_ONLY', error.message);
  }
  if (error instanceof OwnerAgentExistsError) return refuse(409, 'AGENT_EXISTS', error.message);
  if (error instanceof OwnerAgentLimitError) {
    return refuse(409, 'AGENT_LIMIT_REACHED', error.message);
  }
  if (error instanceof OwnerAgentNotFoundError) {
    return refuse(404, hostErrorCode('AGENT_NOT_FOUND'), 'no such agent');
  }
  return undefined;
}

const command = (key: string, apply: () => Promise<AcceptedCommand>) =>
  ownerCommand('agent', key, apply, refusalOf);

export const listAgents: OperationHandler<'listAgents'> = currentOwner(async ({ caller }) => {
  const agents = await listAgentsForOwner(caller.principal.ownerId);
  return json(200, {
    agents: agents.map((agent) => ({
      ...agent,
      createdAt: agent.createdAt.toISOString(),
      updatedAt: agent.updatedAt.toISOString(),
    })),
  });
});

export const createAgent: OperationHandler<'createAgent'> = ({ caller, idempotencyKey, body }) =>
  command(idempotencyKey, () => createAgentOnce(caller.principal, idempotencyKey, body));

export const updateAgent: OperationHandler<'updateAgent'> = ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  command(idempotencyKey, () =>
    updateAgentOnce(caller.principal, idempotencyKey, { ...body, id: params.id! }),
  );

export const deleteAgent: OperationHandler<'deleteAgent'> = ({ caller, idempotencyKey, params }) =>
  command(idempotencyKey, () => deleteAgentOnce(caller.principal, idempotencyKey, params.id!));
