import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OwnerAuthMethod } from '@/lib/server/identity/types';

/**
 * /api/agents/import and the server resolver on the real route, owner seam and
 * an in-memory PostgreSQL: the import takes what the client's schema allows and
 * is safe to repeat, and custom agents are resolved for their owner alone. The
 * commands: `tests/kernel/server/agents.pg.test.ts`.
 */

class PGlitePool {
  constructor(readonly db: PGlite) {}
  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }
  async connect() {
    return {
      query: (text: string, params?: unknown[]) => this.db.query(text, params),
      release() {},
    };
  }
  on() {}

  async end() {
    await this.db.close();
  }
}

const sessionMethod: OwnerAuthMethod = {
  name: 'test-session',
  authenticate: async (req) => {
    const user = req.headers.get('x-test-session');
    if (!user) return { status: 'not-applicable' };
    return {
      status: 'authenticated',
      principal: { ownerId: `user:${user}`, kind: 'user', roles: new Set(), assurance: 'verified' },
    };
  },
};

function agent(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Agent ${id}`,
    role: 'student',
    persona: 'Asks good questions.',
    avatar: '/avatars/curious.png',
    color: '#ec4899',
    allowedActions: ['wb_open'],
    priority: 5,
    ...extra,
  };
}

describe('/api/agents/import', () => {
  let pool: PGlitePool;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://agents-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('ACCESS_CODE', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [sessionMethod] });
  });

  afterEach(async () => {
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    await pool.end();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const request = (user: string, path: string, method: string, body?: unknown) =>
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'x-test-session': user, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) as never;

  /** The owner's own agents, as the server keeps them. */
  async function list(user: string) {
    const { listOwnerAgents } = await import('@/lib/server/agents/store');
    return (await listOwnerAgents(pool as never, `user:${user}`)).map((stored) => stored.agent);
  }
  async function create(user: string, body: object) {
    const { createOwnerAgent, ensureOwnerAgentSchema } = await import('@/lib/server/agents/store');
    await ensureOwnerAgentSchema(pool as never);
    await createOwnerAgent(pool as never, `user:${user}`, body as never);
  }
  async function importAgents(user: string, body: unknown) {
    const { POST } = await import('@/app/api/agents/import/route');
    return POST(request(user, '/api/agents/import', 'POST', body));
  }

  it('imports browser agents once, keeping what the owner already has', async () => {
    await create('alice', agent('tutor', { name: 'Server tutor' }));
    const body = {
      agents: [
        agent('tutor', { name: 'Browser tutor' }),
        agent('buddy'),
        agent('default-1'),
        { ...agent('broken'), priority: 'high' },
      ],
    };
    const first = await (await importAgents('alice', body)).json();
    expect(first.imported).toEqual(['buddy']);
    expect(first.skipped).toEqual([
      { id: 'default-1', reason: 'built-in' },
      { id: 'broken', reason: expect.stringMatching(/^invalid: priority/) },
      { id: 'tutor', reason: 'exists' },
    ]);
    const second = await (await importAgents('alice', body)).json();
    expect(second.imported).toEqual([]);

    expect(await list('alice')).toEqual([
      expect.objectContaining({ id: 'tutor', name: 'Server tutor' }),
      expect.objectContaining({ id: 'buddy' }),
    ]);
    expect((await importAgents('alice', { agents: 'nope' })).status).toBe(400);
  });

  it('refuses bodies over the size limit', async () => {
    const importing = await importAgents('alice', { agents: [], pad: 'x'.repeat(9 * 1024 * 1024) });
    expect(importing.status).toBe(413);
  });

  it('resolves ids that name Object.prototype members as ordinary ids', async () => {
    for (const id of ['constructor', '__proto__', 'toString']) await create('alice', agent(id));

    const { resolveAgentsForOwner } = await import('@/lib/server/agents/registry');
    const resolved = await resolveAgentsForOwner('user:alice', ['toString', 'constructor']);
    expect(resolved.map((a) => [a.id, a.name])).toEqual([
      ['toString', 'Agent toString'],
      ['constructor', 'Agent constructor'],
    ]);
    // Not inherited: bob has none of them.
    await expect(
      resolveAgentsForOwner('user:bob', ['constructor', 'hasOwnProperty']),
    ).rejects.toMatchObject({
      agentIds: ['constructor', 'hasOwnProperty'],
    });
  });

  it('bounds the largest schema-valid agent, and imports it', async () => {
    const { MAX_AGENT_JSON_BYTES, customAgentSchema } =
      await import('@/lib/orchestration/registry/schema');
    // Every string at its limit, in characters JSON escapes to six bytes.
    const worst = {
      id: 'w'.repeat(128),
      name: '\u0001'.repeat(200),
      role: '\u0001'.repeat(64),
      persona: '\u0001'.repeat(32_000),
      avatar: '\u0001'.repeat(2_048),
      color: '\u0001'.repeat(64),
      allowedActions: Array.from({ length: 64 }, () => '\u0001'.repeat(64)),
      priority: 100,
      voiceConfig: {
        providerId: '\u0001'.repeat(64),
        modelId: '\u0001'.repeat(128),
        voiceId: '\u0001'.repeat(256),
      },
      voiceDesign: {
        identity: '\u0001'.repeat(500),
        texture: '\u0001'.repeat(500),
        delivery: '\u0001'.repeat(500),
      },
    };
    expect(customAgentSchema.safeParse(worst).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(worst))).toBeLessThanOrEqual(MAX_AGENT_JSON_BYTES);
    const imported = await (await importAgents('alice', { agents: [worst] })).json();
    expect(imported.imported).toEqual([worst.id]);
  });

  it('imports a full registry of maximum-size agents in batches', async () => {
    const { runAgentsImport, LEGACY_AGENT_REGISTRY_KEY } =
      await import('@/lib/legacy-browser-import/agents-import');
    const { MAX_CUSTOM_AGENTS } = await import('@/lib/orchestration/registry/schema');
    const { MemoryStorage } = await import('../../legacy-browser-import/harness');
    const routes: Record<string, () => Promise<{ POST: (req: never) => Promise<Response> }>> = {
      '/api/identity/legacy-import-binding': () =>
        import('@/app/api/identity/legacy-import-binding/route') as never,
      '/api/agents/import': () => import('@/app/api/agents/import/route') as never,
    };
    const fetchToRoutes = vi.fn(async (url: string, init?: RequestInit) => {
      const { POST } = await routes[url]!();
      return POST(
        new Request(`http://localhost${url}`, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            'x-test-session': 'alice',
            'sec-fetch-site': 'same-origin',
          },
        }) as never,
      );
    });
    const storage = new MemoryStorage();
    const agents = Array.from({ length: MAX_CUSTOM_AGENTS }, (_, index) =>
      agent(`big-${index}`, { persona: '课'.repeat(32_000), isDefault: false }),
    );
    storage.setItem(
      LEGACY_AGENT_REGISTRY_KEY,
      JSON.stringify({ state: { agents: Object.fromEntries(agents.map((a) => [a.id, a])) } }),
    );

    await expect(runAgentsImport({ fetch: fetchToRoutes, storage })).resolves.toEqual({
      outcome: 'imported',
      imported: MAX_CUSTOM_AGENTS,
      pending: [],
    });
    const posts = fetchToRoutes.mock.calls.filter(([url]) => url === '/api/agents/import');
    expect(posts.length).toBeGreaterThan(1);
    expect(await list('alice')).toHaveLength(MAX_CUSTOM_AGENTS);
  }, 60_000);

  describe('the server resolver', () => {
    it('resolves built-in and custom ids in order, and names every unknown one', async () => {
      await create('alice', agent('tutor'));
      const { resolveAgentsForOwner, listAgentsForOwner, UnknownAgentsError } =
        await import('@/lib/server/agents/registry');

      const resolved = await resolveAgentsForOwner('user:alice', ['tutor', 'default-1']);
      expect(resolved.map((a) => [a.id, a.isDefault])).toEqual([
        ['tutor', false],
        ['default-1', true],
      ]);
      expect(resolved[0]!.createdAt).toBeInstanceOf(Date);

      const refusal = resolveAgentsForOwner('user:bob', ['default-2', 'tutor', 'ghost']);
      await expect(refusal).rejects.toBeInstanceOf(UnknownAgentsError);
      await expect(refusal).rejects.toMatchObject({
        code: 'UNKNOWN_AGENTS',
        agentIds: ['tutor', 'ghost'],
      });

      expect((await listAgentsForOwner('user:alice')).map((a) => a.id)).toEqual([
        'default-1',
        'default-2',
        'default-3',
        'default-4',
        'default-5',
        'default-6',
        'tutor',
      ]);
    });

    it('resolves built-in ids without the database', async () => {
      const { resolveAgentsForOwner } = await import('@/lib/server/agents/registry');
      const query = vi.spyOn(pool, 'query');
      const resolved = await resolveAgentsForOwner('user:alice', ['default-3']);
      expect(resolved.map((a) => a.id)).toEqual(['default-3']);
      expect(query).not.toHaveBeenCalled();
    });
  });
});
