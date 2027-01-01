/**
 * The owner's custom agents as the browser calls them: the `agents` of the
 * Runtime contract, which the web server forwards under `/api/v1`. Built-in
 * agents are in code. Used by the registry store (`./store.ts`); nothing here
 * keeps state. A refusal is the SDK's `RuntimeApiError`.
 */
import { createRuntimeClient, RuntimeApiError, type Agent } from '@/runtime/contract/generated/sdk';
import { sendCommand } from '@/lib/utils/runtime-command';

import type { CustomAgent, CustomAgentFields } from './schema';
import type { AgentConfig } from './types';

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, cache: 'no-store' }),
});

function agentConfig({ createdAt, updatedAt, ...agent }: Agent): AgentConfig {
  return {
    ...(agent as Omit<AgentConfig, 'createdAt' | 'updatedAt'>),
    createdAt: new Date(createdAt),
    updatedAt: new Date(updatedAt),
  };
}

/** The owner's custom agents (the built-in ones come from code). */
export async function fetchCustomAgents(): Promise<AgentConfig[]> {
  const { agents } = await runtime.listAgents();
  return agents.filter((agent) => !agent.isDefault).map(agentConfig);
}

export async function createCustomAgent(agent: CustomAgent): Promise<void> {
  await sendCommand('create-agent', (idempotencyKey) =>
    runtime.createAgent({ idempotencyKey, body: agent }),
  );
}

export async function updateCustomAgent(id: string, fields: CustomAgentFields): Promise<void> {
  await sendCommand('update-agent', (idempotencyKey) =>
    runtime.updateAgent({ id, idempotencyKey, body: fields }),
  );
}

/** Delete a custom agent; one that is already gone counts as deleted. */
export async function deleteCustomAgent(id: string): Promise<void> {
  try {
    await sendCommand('delete-agent', (idempotencyKey) =>
      runtime.deleteAgent({ id, idempotencyKey }),
    );
  } catch (error) {
    if (!(error instanceof RuntimeApiError && error.status === 404)) throw error;
  }
}
