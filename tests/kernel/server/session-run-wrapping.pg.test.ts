/**
 * A host's `wrapExecution` around the agent's runs: what it is told, that the
 * model is asked inside its context, and how a run it refuses or stops ends.
 * The claim, the runner and the stores are the real ones; only the model is not.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const driver = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: async () => ({
    connection: {
      model: driver.model,
      modelString: 'test:driver',
      resolution: { registryId: 'openai' },
    },
    piModel: {
      api: 'openai-completions',
      provider: 'test',
      id: 'driver',
      contextWindow: 128_000,
      maxTokens: 8192,
    },
    reservedOutputTokens: 8192,
  }),
}));
vi.mock('@/lib/server/model-config/runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/runtime')>()),
  assertWorkspaceModelsAuthorized: async () => {},
}));
vi.mock('@/lib/server/agent-runtime/conversation-title-task', () => ({
  scheduleConversationTitle: () => {},
  recoverConversationTitle: () => {},
}));

import { claimOwner } from '@/lib/persistence/owner-claims';
import { runSession } from '@/lib/server/agent-runtime/runner';
import { getAgentSessionMaterialStore } from '@/lib/server/agent-runtime/session-materials';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import {
  configureGenerationRunHooks,
  type GenerationExecutionContext,
  type GenerationRunHooks,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';

import { bootKernel, type Kernel } from './_kernel';

class HostError extends Error {}
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const answers = (text: string) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: 'text-start' as const, id: '1' },
      { type: 'text-delta' as const, id: '1', delta: text },
      { type: 'text-end' as const, id: '1' },
      {
        type: 'finish' as const,
        usage,
        finishReason: { unified: 'stop' as const, raw: 'stop' },
      },
    ],
  }),
});

describe.skipIf(!process.env.PG_CONTRACT_URL)('wrapExecution of an agent run', () => {
  const scope = new AsyncLocalStorage<GenerationExecutionContext>();
  let kernel: Kernel;
  let executions: GenerationExecutionContext[];
  /** The context each model request was made in. */
  let requests: (GenerationExecutionContext | undefined)[];
  /** What the model does; an answer when unset. */
  let request: (() => void) | undefined;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_session_wrapping_test');
    await getAgentSessionMaterialStore();
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    executions = [];
    requests = [];
    request = undefined;
    driver.model = new MockLanguageModelV3({
      doStream: async () => {
        requests.push(scope.getStore());
        request?.();
        return answers('Done.');
      },
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
  });
  afterAll(() => kernel?.close());

  function host(hooks: Omit<GenerationRunHooks, 'name'> = {}) {
    resetGenerationRunHooksForTests();
    configureGenerationRunHooks({
      name: 'host',
      wrapExecution: (context, execute) => {
        executions.push(context);
        return scope.run(context, execute);
      },
      ...hooks,
    });
  }

  const newOwner = () => `anon:${randomUUID()}`;
  const key = () => randomUUID();
  const create = async (owner: string, text = 'Explain tides') =>
    (await kernel.as(owner).createSession({ idempotencyKey: key(), body: { text } })).resource.id;
  const send = (owner: string, id: string, text: string) =>
    kernel.as(owner).sendSessionMessage({ id, idempotencyKey: key(), body: { text } });

  /** Claims the conversation and runs it to its next stop, as the runner does. */
  async function run(id: string, leaseTtlMs = 60_000) {
    const store = await getAgentSessionStore();
    const claimed = await store.claimNextSession(`worker-${randomUUID()}`, process.pid, {
      leaseTtlMs,
      maxAttempts: 5,
      sessionId: id,
    });
    if (!claimed) throw new Error('nothing to claim');
    await runSession({ running: new Map(), shuttingDown: false }, claimed);
    return (await store.getSession(id))!;
  }
  const lastEnd = async (id: string) =>
    (
      await kernel.pool.query(
        `SELECT data FROM agent_session_events
          WHERE session_id = $1 AND type = 'session_end' ORDER BY seq DESC LIMIT 1`,
        [id],
      )
    ).rows[0]?.data;

  it('runs the agent in the context of the host, with the attributes of the newest message', async () => {
    let turn = 0;
    host({
      authorizeSessionTurn: async () =>
        ++turn === 3 ? { allow: true } : { allow: true, attributes: { turn: `${turn}` } },
    });
    const owner = newOwner();
    const id = await create(owner);
    expect((await run(id)).status).toBe('succeeded');
    const first = {
      kind: 'agent-session',
      sessionId: id,
      ownerId: owner,
      currentOwnerId: owner,
      stageId: expect.any(String),
      attributes: { turn: '1' },
      attempt: 1,
      takeover: false,
    };
    expect(executions).toEqual([first]);
    expect(requests).toEqual([first]);

    await send(owner, id, 'Shorter');
    await run(id);
    await send(owner, id, 'Longer');
    await run(id);
    expect(executions.map((context) => 'attributes' in context && context.attributes)).toEqual([
      { turn: '1' },
      { turn: '2' },
      {},
    ]);
    expect(requests).toEqual(executions);
  });

  it('ignores attributes that are not of the newest message', async () => {
    host({ authorizeSessionTurn: async () => ({ allow: true, attributes: { plan: 'trial' } }) });
    const owner = newOwner();
    const id = await create(owner);
    // Posted by the server itself: nobody is asked about it.
    await (await getAgentSessionStore()).postUserMessage(id, { text: 'From the server' });
    await run(id);
    expect(executions).toMatchObject([{ attributes: {} }]);
  });

  it('tells a takeover, and the account the conversation was claimed into', async () => {
    host({ authorizeSessionTurn: async () => ({ allow: true, attributes: { plan: 'trial' } }) });
    const owner = newOwner();
    const account = `account-${randomUUID()}`;
    const id = await create(owner);
    const store = await getAgentSessionStore();
    await store.claimNextSession('gone', 1, { leaseTtlMs: 60_000, maxAttempts: 5, sessionId: id });
    await claimOwner(owner, account, { toKind: 'user' });
    await kernel.pool.query(
      `UPDATE agent_sessions SET lease_heartbeat_at = lease_heartbeat_at - 3600000 WHERE id = $1`,
      [id],
    );
    await run(id);
    expect(executions).toMatchObject([
      { currentOwnerId: account, attributes: { plan: 'trial' }, attempt: 2, takeover: true },
    ]);
  });

  it('fails a run the host refuses, and keeps its message for the next', async () => {
    let open = false;
    host({
      wrapExecution: async (context, execute) => {
        executions.push(context);
        if (!open) throw new HostError('No credit left');
        return execute();
      },
      classifyFailure: (error) =>
        error instanceof HostError
          ? { errorCode: 'NO_CREDIT', statusCode: 402, retryable: false }
          : undefined,
    });
    const owner = newOwner();
    const id = await create(owner);
    // Once, and not tried again by itself.
    expect(await run(id)).toMatchObject({ status: 'failed', error: 'No credit left', attempt: 0 });
    expect(await lastEnd(id)).toEqual({
      status: 'failed',
      error: 'No credit left',
      errorCode: 'NO_CREDIT',
      statusCode: 402,
    });
    expect(requests).toEqual([]);

    open = true;
    await send(owner, id, 'Go on');
    expect((await run(id)).status).toBe('succeeded');
    const { rows } = await kernel.pool.query(
      `SELECT count(*)::int AS prompts FROM agent_session_events
        WHERE session_id = $1 AND type = 'message_end' AND data->'message'->>'role' = 'user'`,
      [id],
    );
    expect(rows).toEqual([{ prompts: 2 }]);
  });

  it('tries a run again whose refusal the host does not call final', async () => {
    host({
      wrapExecution: async (context, execute) => {
        if (executions.push(context) === 1) throw new Error('The ledger did not answer');
        return execute();
      },
    });
    const id = await create(newOwner());
    expect((await run(id)).status).toBe('queued');
    expect((await run(id)).status).toBe('succeeded');
    expect(executions.map(({ kind }) => kind)).toEqual(['agent-session', 'agent-session']);
    expect(executions).toMatchObject([{ attempt: 1 }, { attempt: 2 }]);
  });

  it('ends the run with the failure of the host, thrown in a model request', async () => {
    let retryable = false;
    host({
      classifyFailure: (error) =>
        error instanceof HostError ? { errorCode: 'NO_CREDIT', retryable } : undefined,
    });
    request = () => {
      throw new HostError('No credit left');
    };
    const id = await create(newOwner());
    expect(await run(id)).toMatchObject({ status: 'failed', attempt: 0 });
    expect(await lastEnd(id)).toMatchObject({ error: 'No credit left', errorCode: 'NO_CREDIT' });
    expect(requests).toHaveLength(1);

    // One the host does not know has no code of the host.
    const other = await create(newOwner());
    retryable = true;
    request = () => {
      throw new Error('Unknown model');
    };
    expect(await run(other)).toMatchObject({ status: 'failed', attempt: 1 });
    expect(await lastEnd(other)).toMatchObject({
      error: 'Unknown model',
      errorCode: 'INTERNAL_ERROR',
    });
  });

  it('keeps the outcome of a run whose wrapper fails after it', async () => {
    host({
      wrapExecution: async (_context, execute) => {
        await execute();
        throw new Error('The ledger did not answer');
      },
    });
    const id = await create(newOwner());
    expect((await run(id)).status).toBe('succeeded');
    expect(await lastEnd(id)).toMatchObject({ status: 'succeeded' });
  });

  it('stops a run the owner stopped while the host was preparing it', async () => {
    const owner = newOwner();
    const id = await create(owner);
    host({
      wrapExecution: async (_context, execute) => {
        await kernel.as(owner).cancelSession({ id, idempotencyKey: key() });
        return execute();
      },
    });
    expect((await run(id)).status).toBe('cancelled');
  });
});
