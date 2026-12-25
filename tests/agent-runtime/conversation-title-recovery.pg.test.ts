/**
 * An automatic title survives the process that was generating it: the runner's
 * next claim of the session finishes it, on a real PostgreSQL.
 */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  pool: undefined as unknown as Pool,
  generateConversationTitle: vi.fn<(text: string) => Promise<string | null>>(),
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: runtime.pool }),
}));
vi.mock('@/lib/persistence/schema-boot-check', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/persistence/schema-boot-check')>()),
  assertRuntimeSchemaCompatibility: async () => {},
}));
vi.mock('@/lib/server/model-config/runtime', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/server/model-config/runtime')>()),
  backgroundWorkspaceId: async () => null,
}));
vi.mock('@/lib/server/agent-runtime/conversation-title-generator', () => ({
  // Leaves 100 ms of the recovery wait, which adds five seconds to this.
  CONVERSATION_TITLE_TIMEOUT_MS: -4_900,
  generateConversationTitle: runtime.generateConversationTitle,
}));
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { startAgentRunner } from '@/lib/server/agent-runtime/runner';

const contractUrl = process.env.PG_CONTRACT_URL;

describe.skipIf(!contractUrl)('automatic title recovery (PostgreSQL)', () => {
  let admin: Pool;
  let schema: string;
  let runner: ReturnType<typeof startAgentRunner> | undefined;

  beforeEach(async () => {
    schema = `title_recovery_${randomUUID().replaceAll('-', '')}`;
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    runtime.pool = new Pool({
      connectionString: contractUrl,
      options: `-c search_path=${schema}`,
    });
    // A distinct URL per case: the store is cached by connection string.
    const url = new URL(contractUrl!);
    url.searchParams.set('application_name', schema);
    vi.stubEnv('DATABASE_URL', url.toString());
    runtime.generateConversationTitle.mockReset().mockResolvedValue('Recovered title');
  });

  afterEach(async () => {
    await runner?.stop({ timeoutMs: 5_000 });
    runner = undefined;
    await runtime.pool.end();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
      vi.unstubAllEnvs();
    }
  });

  async function createSession() {
    const store = await getAgentSessionStore();
    await store.createSession({
      id: 'session-1',
      ownerId: 'owner',
      prompt: 'Plan a lesson on tides',
      titleState: 'pending',
    });
    return store;
  }

  it('finishes a title reserved by a process that stopped before writing it', async () => {
    const store = await createSession();
    // The stopped process got this far and no further.
    await store.claimAutomaticSessionTitle('session-1', 'owner');

    runner = startAgentRunner();
    await expect
      .poll(async () => (await store.getSession('session-1'))?.title, { timeout: 10_000 })
      .toBe('Recovered title');
    expect(runtime.generateConversationTitle).toHaveBeenCalledExactlyOnceWith(
      'Plan a lesson on tides',
      null,
    );
  });

  it('keeps the title the user set while the recovered one was generated', async () => {
    const store = await createSession();
    await store.claimAutomaticSessionTitle('session-1', 'owner');
    let finish!: (title: string) => void;
    runtime.generateConversationTitle.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    runner = startAgentRunner();
    await expect
      .poll(() => runtime.generateConversationTitle.mock.calls.length, { timeout: 10_000 })
      .toBe(1);
    await store.setManualSessionTitle('session-1', 'owner', 'My own title');
    const commit = vi.spyOn(store, 'setAutomaticSessionTitle');
    finish('Recovered title');
    await expect.poll(() => commit.mock.settledResults[0]?.value).toBeNull();
    expect((await store.getSession('session-1'))?.title).toBe('My own title');
  });
});
