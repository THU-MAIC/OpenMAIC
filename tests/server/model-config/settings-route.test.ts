import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OwnerAuthMethod } from '@/lib/server/identity/types';
const accountModels = vi.hoisted(() => vi.fn(async () => []));
vi.mock('@/lib/server/chatgpt-plan/model', () => ({ listChatGPTPlanModels: accountModels }));

/**
 * /api/model-config on the real route, owner seam and an in-memory
 * PostgreSQL: a workspace reads and edits its own settings, keys never come
 * back, locks and revisions hold, and what it saves is what its calls use.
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
  async end() {
    await this.db.close();
  }
}

const sessionMethod: OwnerAuthMethod = {
  name: 'test-session',
  authenticate: async (req) => {
    const user = req.headers.get('x-test-session');
    if (!user) return { status: 'not-applicable' };
    if (user === 'bad') return { status: 'invalid', reason: 'unknown session' };
    return {
      status: 'authenticated',
      principal: {
        ownerId: `user:${user}`,
        kind: 'user',
        roles: new Set(),
        assurance: 'verified',
      },
    };
  },
};

const SECRET = 'sk-alice-workspace-secret-4321';

describe('/api/model-config', () => {
  let pool: PGlitePool;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://model-config-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('ACCESS_CODE', '');
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'route-test-instance-secret');
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [sessionMethod] });
    const { resetInstanceKeyForTests } = await import('@/lib/server/secret-box');
    resetInstanceKeyForTests();
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            operator: {
              preset: 'deepseek',
              apiKey: 'sk-operator',
              models: ['deepseek-v4-pro', 'deepseek-flash'],
            },
          },
          slots: { video: null },
          lock: ['video'],
        },
      },
      legacy: false,
      notices: [],
    });
  });

  afterEach(async () => {
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    resetOwnerAuthenticationForTests();
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
    await pool.end();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function get(user: string) {
    const { GET } = await import('@/app/api/model-config/route');
    return GET(
      new Request('http://localhost/api/model-config', {
        headers: { 'x-test-session': user },
      }) as never,
    );
  }

  async function put(user: string, revision: number | null, change: unknown) {
    const { PUT } = await import('@/app/api/model-config/route');
    return PUT(
      new Request('http://localhost/api/model-config', {
        method: 'PUT',
        headers: { 'x-test-session': user, 'content-type': 'application/json' },
        body: JSON.stringify({ revision, change }),
      }) as never,
    );
  }

  it('opens personal plan account controls without waiting for remote discovery on reads or writes', async () => {
    vi.stubEnv('OPENMAIC_CHATGPT_PLAN_ENABLED', 'true');
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    const { resetOwnerAuthenticationForTests } = await import('@/lib/server/identity/registry');
    const { configureOwnerAuthentication, singleUserAuthMethod } =
      await import('@/lib/server/identity');
    resetOwnerAuthenticationForTests();
    configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
    const saved = await (
      await put('personal', null, {
        kind: 'provider',
        id: 'mine',
        preset: 'chatgpt-plan',
        models: ['listed'],
      })
    ).json();
    expect(saved.providers).toContainEqual(
      expect.objectContaining({ id: 'mine', accountModelsUrl: '/api/chatgpt-plan/models' }),
    );
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          allowUserKeys: false,
          providers: { personal: { preset: 'chatgpt-plan', models: ['listed'] } },
        },
      },
      legacy: false,
      notices: [],
    });
    const reloaded = await (await get('personal')).json();
    expect(reloaded.providers).toContainEqual(
      expect.objectContaining({ id: 'personal', accountModelsUrl: '/api/chatgpt-plan/models' }),
    );
    expect(reloaded.providers.some((p: { id: string }) => p.id === 'mine')).toBe(false);
    resetOwnerAuthenticationForTests();
    configureOwnerAuthentication({ methods: [sessionMethod, singleUserAuthMethod()] });
    const hosted = await (await get('alice')).json();
    expect(hosted.providers.find((p: { id: string }) => p.id === 'personal')).not.toHaveProperty(
      'accountModelsUrl',
    );
    expect(accountModels).not.toHaveBeenCalled();
  });

  it('reads and edits the workspace settings, keeping keys out of every answer', async () => {
    const initial = await (await get('alice')).json();
    expect(initial.revision).toBeNull();
    expect(initial.allowUserKeys).toBe(true);
    expect(initial).not.toHaveProperty('policy');

    let response = await put('alice', null, {
      kind: 'provider',
      id: 'mine',
      preset: 'openai',
      apiKey: SECRET,
    });
    expect(response.status).toBe(200);
    let view = await response.json();
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(view.revision).toBe(1);
    expect(view.providers).toContainEqual({
      capabilities: expect.any(Object),
      id: 'mine',
      preset: 'openai',
      presetName: 'OpenAI',
      presetKind: 'single',
      source: 'workspace',
      key: { set: true, mask: '…4321' },
    });

    response = await put('alice', 1, { kind: 'slots', set: { llm: 'mine:gpt-5.6' } });
    view = await response.json();
    expect(
      view.slots.find((slot: { slot: string }) => slot.slot === 'classroom').effective,
    ).toMatchObject({
      status: 'assigned',
      source: 'workspace',
      resolvedAt: 'llm',
      modelId: 'gpt-5.6',
    });

    // Stored sealed: neither column holds the key in plain text.
    const rows = await pool.query(
      'SELECT config::text AS c, secrets::text AS s FROM workspace_model_config',
    );
    expect(JSON.stringify(rows)).not.toContain(SECRET);

    // What the workspace saved is what its calls use.
    const { resolveModel } = await import('@/lib/server/resolve-model');
    const resolved = await resolveModel({ stage: 'quiz-grade', workspaceId: 'user:alice' });
    expect(resolved).toMatchObject({ providerId: 'openai', modelId: 'gpt-5.6', apiKey: SECRET });
  });

  it('keeps each workspace to its own settings', async () => {
    await put('alice', null, { kind: 'slots', set: { image: null } });
    const bob = await (await get('bob')).json();
    expect(bob.revision).toBeNull();
    expect(
      bob.slots.find((slot: { slot: string }) => slot.slot === 'image').assignment,
    ).toBeUndefined();
  });

  it('refuses stale revisions and locked slots', async () => {
    await put('alice', null, { kind: 'slots', set: { image: null } });
    const stale = await put('alice', null, { kind: 'slots', set: { tts: null } });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe('CONFLICT');
    const locked = await put('alice', 1, { kind: 'slots', set: { video: 'operator:x' } });
    expect(locked.status).toBe(409);
    expect((await locked.json()).error.code).toBe('SLOT_LOCKED');
    // A slot below a locked one is fixed with it.
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            operator: {
              preset: 'deepseek',
              apiKey: 'sk-operator',
              models: ['deepseek-v4-pro', 'deepseek-flash'],
            },
          },
          slots: { llm: 'operator:deepseek-v4-pro' },
          lock: ['llm'],
        },
      },
      legacy: false,
      notices: [],
    });
    const below = await put('alice', 1, {
      kind: 'slots',
      set: { 'course.content.slide': 'operator:deepseek-flash' },
    });
    expect(below.status).toBe(409);
    expect((await below.json()).error.code).toBe('SLOT_LOCKED');
  });

  it('refuses a thinking effort on the agent slot, and drops the one it inherits', async () => {
    const refused = await put('alice', null, {
      kind: 'slots',
      set: { agent: { model: 'operator:deepseek-flash', thinking: { effort: 'high' } } },
    });
    expect(refused.status).toBe(400);
    const error = (await refused.json()).error;
    expect(error.code).toBe('INVALID_ASSIGNMENT');
    expect(error.message).toContain('the agent slot cannot set a thinking effort');
    expect((await get('alice')).status).toBe(200);
    expect((await (await get('alice')).json()).revision).toBeNull();

    // On/off without an effort is fine on the agent itself.
    const toggled = await put('alice', null, {
      kind: 'slots',
      set: { agent: { model: 'operator:deepseek-flash', thinking: { mode: 'disabled' } } },
    });
    expect(toggled.status).toBe(200);

    // A level picked for the default model is saved, and the agent that
    // follows it runs without the effort.
    const saved = await put('alice', 1, {
      kind: 'slots',
      set: {
        llm: { model: 'operator:deepseek-flash', thinking: { mode: 'enabled', effort: 'max' } },
      },
      clear: ['agent'],
    });
    expect(saved.status).toBe(200);
    const { resolveAgentDriverModel } =
      await import('@/lib/server/agent-runtime/agent-driver-model');
    const driver = await resolveAgentDriverModel('user:alice');
    expect(driver.connection).toMatchObject({
      modelId: 'deepseek-flash',
      thinkingConfig: { mode: 'enabled' },
    });
  });

  it('answers a refused credential with 401 and a malformed body with 400', async () => {
    expect((await get('bad')).status).toBe(401);
    const malformed = await put('alice', 'x' as never, { kind: 'slots' });
    expect(malformed.status).toBe(400);
  });

  it('imports browser settings once, keeping what the workspace already has', async () => {
    const { POST } = await import('@/app/api/model-config/import/route');
    const importFor = (user: string, body: unknown) =>
      POST(
        new Request('http://localhost/api/model-config/import', {
          method: 'POST',
          headers: { 'x-test-session': user, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }) as never,
      );
    const proposal = {
      providers: {
        mine: { preset: 'openai', apiKey: SECRET },
        operator: { preset: 'openai', apiKey: 'sk-takeover' },
        local: { preset: 'comfyui-image' },
      },
      slots: { llm: 'mine:gpt-5.6', video: 'mine:sora' },
    };

    let response = await importFor('alice', proposal);
    expect(response.status).toBe(200);
    let answer = await response.json();
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(answer.imported).toEqual([
      { kind: 'provider', id: 'mine' },
      { kind: 'slot', id: 'llm' },
    ]);
    expect(
      answer.skipped.map((entry: { kind: string; id: string }) => `${entry.kind}:${entry.id}`),
    ).toEqual(['provider:operator', 'provider:local', 'slot:video']);
    expect(answer.view.revision).toBe(1);

    // Repeating it changes nothing, and finds its own provider there.
    response = await importFor('alice', proposal);
    answer = await response.json();
    expect(answer.imported).toEqual([]);
    expect(answer.skipped).toContainEqual(
      expect.objectContaining({ kind: 'provider', id: 'mine', code: 'EXISTS_SAME' }),
    );
    expect(answer.view.revision).toBe(1);

    // Another owner sees none of it.
    expect((await (await get('bob')).json()).revision).toBeNull();

    expect((await importFor('alice', { providers: 'nope' })).status).toBe(400);
  });

  it('answers malformed changes with 400, never a server error', async () => {
    const { PUT } = await import('@/app/api/model-config/route');
    const raw = (body: string) =>
      PUT(
        new Request('http://localhost/api/model-config', {
          method: 'PUT',
          headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
          body,
        }) as never,
      );
    for (const body of [
      'null',
      JSON.stringify({ revision: null, change: { kind: 'slots', clear: {} } }),
      JSON.stringify({ revision: null, change: { kind: 'provider', id: 'x' } }),
      JSON.stringify({ revision: 1.5, change: { kind: 'remove-provider', id: 'x' } }),
      JSON.stringify({ revision: null, change: { kind: 'nope' } }),
    ]) {
      expect((await raw(body)).status).toBe(400);
    }
  });

  it('checks the shape of a change before anything else', async () => {
    const { PUT } = await import('@/app/api/model-config/route');
    const answer = async (body: string) => {
      const response = await PUT(
        new Request('http://localhost/api/model-config', {
          method: 'PUT',
          headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
          body,
        }) as never,
      );
      return { status: response.status, error: (await response.json()).error };
    };
    const change = (fields: Record<string, unknown>) =>
      JSON.stringify({ revision: null, change: fields });
    const provider = (fields: Record<string, unknown>) =>
      change({ kind: 'provider', id: 'mine', preset: 'openai', ...fields });
    const refusals: Record<string, string> = {
      'no revision': JSON.stringify({ change: { kind: 'slots' } }),
      'negative revision': JSON.stringify({ revision: -1, change: { kind: 'slots' } }),
      'unsafe revision': JSON.stringify({ revision: 2 ** 53, change: { kind: 'slots' } }),
      'unknown key': JSON.stringify({ revision: null, change: { kind: 'slots' }, force: true }),
      'unknown key of a change': change({ kind: 'slots', extra: 1 }),
      'fields of another change': change({ kind: 'remove-provider', id: 'mine', preset: 'openai' }),
      '__proto__ key': '{"revision":null,"change":{"kind":"slots"},"__proto__":{}}',
      'empty assignment': change({ kind: 'slots', set: { llm: '' } }),
      'numeric assignment': change({ kind: 'slots', set: { llm: 1 } }),
      'list assignment': change({ kind: 'slots', set: { llm: [] } }),
      'long slot id': change({ kind: 'slots', set: { ['x'.repeat(129)]: null } }),
      'numeric assignment under a key with a line break': change({
        kind: 'slots',
        set: { 'a\nb': 1 },
      }),
      'empty slot id to clear': change({ kind: 'slots', clear: [''] }),
      'empty id': provider({ id: '' }),
      // 65 emoji are 130 UTF-16 units.
      'long id': provider({ id: '😀'.repeat(65) }),
      'null key': provider({ apiKey: null }),
      'empty endpoint': provider({ baseUrl: '' }),
      'empty model': provider({ models: ['a', ''] }),
      'context window 0': provider({ modelContextWindows: { a: 0 } }),
      'unsafe context window': provider({ modelContextWindows: { a: 2 ** 53 } }),
      'empty model name': provider({ modelVision: { '': true } }),
      'vision in words': provider({ modelVision: { a: 'yes' } }),
    };
    for (const [name, body] of Object.entries(refusals)) {
      expect({ name, ...(await answer(body)) }).toEqual({
        name,
        status: 400,
        error: { code: 'INVALID_REQUEST', message: 'Expected { revision, change }' },
      });
    }

    // Shapes that pass, and what the checks after them say.
    expect(
      await answer('{"revision":null,"change":{"kind":"slots","set":{"__proto__":1}}}'),
    ).toEqual({ status: 200, error: undefined });
    expect((await answer(change({ kind: 'slots', set: { nope: null } }))).error?.code).not.toBe(
      'INVALID_REQUEST',
    );
    const cleared = provider({
      apiKey: '',
      baseUrl: null,
      models: null,
      modelContextWindows: null,
      modelVision: null,
    }).replace('"revision":null', '"revision":1');
    expect((await answer(cleared)).error?.code).not.toBe('INVALID_REQUEST');
  });

  it('checks the shape of an import, and leaves each item to its own check', async () => {
    const { POST } = await import('@/app/api/model-config/import/route');
    const post = async (body: string) => {
      const response = await POST(
        new Request('http://localhost/api/model-config/import', {
          method: 'POST',
          headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
          body,
        }) as never,
      );
      return { status: response.status, body: await response.json() };
    };
    for (const body of [
      'not json',
      'null',
      '[]',
      '{"extra":1}',
      '{"providers":null}',
      '{"providers":[]}',
      '{"providers":{"":{}}}',
      JSON.stringify({ providers: { ['x'.repeat(65)]: {} } }),
      '{"slots":"llm"}',
      '{"slots":{"":null}}',
      '{"__proto__":{}}',
    ]) {
      expect({ sent: body, ...(await post(body)) }).toEqual({
        sent: body,
        status: 400,
        body: {
          error: { code: 'INVALID_REQUEST', message: 'Expected { providers?, slots? }' },
        },
      });
    }
    const { status, body } = await post(
      '{"providers":{"__proto__":{"preset":"openai"},"a":1,"line\\nbreak":null},"slots":{"__proto__":null}}',
    );
    expect(status).toBe(200);
    expect(body.imported).toEqual([]);
    expect(body.skipped).toEqual([
      { kind: 'provider', id: 'a', code: 'MALFORMED', reason: 'Malformed provider settings' },
      {
        kind: 'provider',
        id: 'line\nbreak',
        code: 'MALFORMED',
        reason: 'Malformed provider settings',
      },
    ]);
  });

  it('imports the valid items of a batch and skips the malformed ones', async () => {
    const { POST } = await import('@/app/api/model-config/import/route');
    const response = await POST(
      new Request('http://localhost/api/model-config/import', {
        method: 'POST',
        headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
        body: JSON.stringify({
          providers: {
            bad_id: { preset: 'openai', apiKey: SECRET },
            typed: { preset: 'openai', apiKey: 42 },
            good: { preset: 'openai', apiKey: SECRET },
          },
          slots: { llm: 'good:gpt-5.6', 'course.outline': { model: 'good:gpt-5.6', bogus: 1 } },
        }),
      }) as never,
    );
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer.imported).toEqual([
      { kind: 'provider', id: 'good' },
      { kind: 'slot', id: 'llm' },
    ]);
    expect(answer.skipped.map((entry: { id: string }) => entry.id)).toEqual([
      'bad_id',
      'typed',
      'course.outline',
    ]);
  });

  it('lets the browser drop a provider only when the workspace stores the same key', async () => {
    const { POST } = await import('@/app/api/model-config/import/route');
    const importFor = (body: unknown) =>
      POST(
        new Request('http://localhost/api/model-config/import', {
          method: 'POST',
          headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }) as never,
      );
    const OTHER = 'sk-browser-other-secret-9876';
    // The workspace's `openai` holds key A, sealed in the database.
    expect(
      (
        await put('alice', null, {
          kind: 'provider',
          id: 'openai',
          preset: 'openai',
          apiKey: SECRET,
        })
      ).status,
    ).toBe(200);
    const stored = await pool.query('SELECT * FROM workspace_model_config');
    expect(stored.rows).toHaveLength(1);
    expect(JSON.stringify(stored.rows)).not.toContain(SECRET);

    const codeFor = async (body: unknown) => {
      const response = await importFor(body);
      expect(response.status).toBe(200);
      const text = await response.text();
      const answer = JSON.parse(text);
      // Neither key comes back, and the outcome says nothing of them but
      // equal or not (the view shows its usual mask).
      for (const key of [SECRET, OTHER]) {
        expect(text).not.toContain(key);
        expect(JSON.stringify(answer.skipped)).not.toContain(key.slice(-4));
      }
      expect(answer.imported).toEqual([]);
      return answer.skipped.map((entry: { kind: string; id: string; code: string }) => [
        entry.kind,
        entry.id,
        entry.code,
      ]);
    };

    // Key B under the same id: the server keeps A, and says it is not B.
    expect(await codeFor({ providers: { openai: { preset: 'openai', apiKey: OTHER } } })).toEqual([
      ['provider', 'openai', 'EXISTS_DIFFERENT'],
    ]);
    // No key, or another endpoint: not the same setting either.
    expect(await codeFor({ providers: { openai: { preset: 'openai' } } })).toEqual([
      ['provider', 'openai', 'EXISTS_DIFFERENT'],
    ]);
    expect(
      await codeFor({
        providers: {
          openai: { preset: 'openai', apiKey: SECRET, baseUrl: 'https://gateway.example.com/v1' },
        },
      }),
    ).toEqual([['provider', 'openai', 'EXISTS_DIFFERENT']]);
    // Key A: the same setting, which the browser may let go of.
    expect(await codeFor({ providers: { openai: { preset: 'openai', apiKey: SECRET } } })).toEqual([
      ['provider', 'openai', 'EXISTS_SAME'],
    ]);

    // Under another instance secret the stored key cannot be opened: nothing is confirmed.
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'another-instance-secret');
    const { resetInstanceKeyForTests } = await import('@/lib/server/secret-box');
    resetInstanceKeyForTests();
    expect(await codeFor({ providers: { openai: { preset: 'openai', apiKey: SECRET } } })).toEqual([
      ['provider', 'openai', 'EXISTS_DIFFERENT'],
    ]);
  });

  it('keeps the browser settings, keys included, when the route refuses the proposal', async () => {
    const { POST } = await import('@/app/api/model-config/import/route');
    const { runModelSettingsImport } =
      await import('@/lib/legacy-browser-import/model-settings-import');
    const { MODEL_SETTINGS_IMPORT_ENDPOINT, MODEL_SETTINGS_IMPORT_KEY } =
      await import('@/lib/legacy-browser-import/model-settings');
    const { readUnimported } =
      await import('@/lib/legacy-browser-import/model-settings-unimported');
    const { BINDING_ENDPOINT } = await import('@/lib/legacy-browser-import/protocol');
    const { MemoryStorage } = await import('../../legacy-browser-import/harness');

    // A readable proposal with a valid provider and key, and one field the
    // route does not expect.
    const storage = new MemoryStorage();
    storage.setItem(
      MODEL_SETTINGS_IMPORT_KEY,
      JSON.stringify({
        providers: { mine: { preset: 'openai', apiKey: SECRET } },
        slots: { llm: 'mine:gpt-5.6' },
        unexpected: true,
      }),
    );
    const statuses: number[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === BINDING_ENDPOINT) return Response.json({ bound: true });
      if (input !== MODEL_SETTINGS_IMPORT_ENDPOINT) throw new Error(`unexpected ${input}`);
      const headers = new Headers(init?.headers);
      headers.set('x-test-session', 'alice');
      const response = await POST(
        new Request(`http://localhost${input}`, { ...init, headers }) as never,
      );
      statuses.push(response.status);
      return response;
    });

    expect(await runModelSettingsImport({ fetch, storage })).toBe('dropped');
    expect(statuses).toEqual([400]);
    expect(storage.getItem(MODEL_SETTINGS_IMPORT_KEY)).toBeNull();
    expect(readUnimported(storage).items).toEqual([
      expect.objectContaining({
        kind: 'provider',
        id: 'mine',
        reason: 'refused',
        settings: { preset: 'openai', apiKey: SECRET },
      }),
      expect.objectContaining({ kind: 'slot', id: 'llm', reason: 'refused' }),
    ]);
    // Nothing reached the workspace, and nothing is sent again.
    expect((await (await get('alice')).json()).revision).toBeNull();
    expect(await runModelSettingsImport({ fetch, storage })).toBe('none');
    expect(statuses).toEqual([400]);
  });

  it('recomputes an import against a settings write that won the race', async () => {
    const persistence = await import('@/lib/persistence/workspace-model-config');
    const { POST } = await import('@/app/api/model-config/import/route');
    const importOnce = () =>
      POST(
        new Request('http://localhost/api/model-config/import', {
          method: 'POST',
          headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
          body: JSON.stringify({
            providers: { mine: { preset: 'openai', apiKey: SECRET } },
            slots: { llm: 'mine:gpt-5.6' },
          }),
        }) as never,
      );
    const save = persistence.saveWorkspaceModelConfig;
    const spy = vi.spyOn(persistence, 'saveWorkspaceModelConfig');
    // A competing write lands between this import's read and its save.
    spy.mockImplementationOnce(async (queryable, ownerId) => {
      await save(queryable, ownerId, { slots: { llm: 'operator:deepseek-v4-pro' } }, null);
      throw new persistence.WorkspaceConfigConflictError();
    });
    let answer = await (await importOnce()).json();
    expect(answer.imported).toEqual([{ kind: 'provider', id: 'mine' }]);
    expect(answer.skipped).toEqual([
      { kind: 'slot', id: 'llm', code: 'EXISTS', reason: 'The workspace already sets this slot' },
    ]);
    expect(answer.view.revision).toBe(2);

    // Losing every time answers 409 and writes nothing.
    spy.mockRejectedValue(new persistence.WorkspaceConfigConflictError());
    const response = await POST(
      new Request('http://localhost/api/model-config/import', {
        method: 'POST',
        headers: { 'x-test-session': 'alice', 'content-type': 'application/json' },
        body: JSON.stringify({ providers: { other: { preset: 'openai', apiKey: SECRET } } }),
      }) as never,
    );
    expect(response.status).toBe(409);
    spy.mockRestore();
    answer = await (await get('alice')).json();
    expect(answer.revision).toBe(2);
  });

  it("asks a token plan's vendor about a new key, and answers the quota to its owner only", async () => {
    const remains = {
      model_remains: [
        {
          model_name: 'general',
          start_time: 0,
          end_time: 18_000_000,
          current_interval_total_count: 0,
          current_interval_usage_count: 0,
          current_interval_status: 1,
          current_interval_remaining_percent: 100,
          current_weekly_total_count: 0,
          current_weekly_usage_count: 0,
          current_weekly_status: 1,
          current_weekly_remaining_percent: 97,
          weekly_end_time: 604_800_000,
        },
      ],
      base_resp: { status_code: 0, status_msg: 'success' },
    };
    const vendor = vi.fn(async () => new Response(JSON.stringify(remains), { status: 200 }));
    vi.doMock('@/lib/server/media-provider-fetch', () => ({ mediaProviderFetch: vendor }));
    try {
      const response = await put('alice', null, {
        kind: 'provider',
        id: 'go',
        preset: 'minimax-intl',
        apiKey: 'sk-cp-go-plan-0001',
      });
      expect(response.status).toBe(200);
      const view = await response.json();
      const go = view.providers.find((entry: { id: string }) => entry.id === 'go');
      expect(go.capabilities.video).toBeUndefined();
      expect(go.capabilities.image).toBeDefined();
      expect(vendor).toHaveBeenCalledTimes(1);

      const { GET } = await import('@/app/api/model-config/plan-status/route');
      const status = (user: string) =>
        GET(
          Object.assign(
            new Request('http://localhost/api/model-config/plan-status?provider=go', {
              headers: { 'x-test-session': user },
            }),
            { nextUrl: new URL('http://localhost/api/model-config/plan-status?provider=go') },
          ) as never,
        );
      const own = await (await status('alice')).json();
      expect(JSON.stringify(own)).not.toContain('sk-cp-go-plan-0001');
      expect(own.quota).toMatchObject({
        status: 'available',
        windows: [
          { period: 'hours', remainingPercent: 100 },
          { period: 'week', remainingPercent: 97 },
        ],
      });
      // A provider on a custom endpoint: a new key for it never goes to the vendor,
      // neither when the endpoint is set nor when a later change leaves it out.
      vendor.mockClear();
      const custom = await put('alice', 1, {
        kind: 'provider',
        id: 'gateway',
        preset: 'minimax-intl',
        apiKey: 'sk-gateway-key-0001',
        baseUrl: 'https://1.1.1.1/v1',
      });
      expect(custom.status).toBe(200);
      const rekeyed = await put('alice', 2, {
        kind: 'provider',
        id: 'gateway',
        preset: 'minimax-intl',
        apiKey: 'sk-gateway-key-0002',
      });
      expect(rekeyed.status).toBe(200);
      expect(vendor).not.toHaveBeenCalled();

      // Another workspace has no such provider: nothing is asked with alice's key.
      vendor.mockClear();
      expect((await (await status('bob')).json()).quota).toEqual({ status: 'unavailable' });
      expect(vendor).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('@/lib/server/media-provider-fetch');
    }
  });
});
