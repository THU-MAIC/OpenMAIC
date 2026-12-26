/**
 * Connecting a token plan by signing in, on the real routes and an in-memory
 * PostgreSQL, against a scripted authorization server on this machine: the
 * loopback callback, the code entered on the provider's page, what is saved,
 * and giving a credential back.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TokenPlanPreset } from '@/lib/config/token-plan-presets';
import type { PlanAccountStart } from '@/lib/plan-accounts/shared';
import type { OwnerAuthMethod } from '@/lib/server/identity/types';
import type { ModelSettingsView } from '@/lib/server/model-config/settings';

const demo = vi.hoisted(() => ({
  account: {
    origin: '',
    clientId: 'demo-client',
    scope: 'models:use credits:read subscription:purchase',
  },
}));

vi.mock('@/lib/config/token-plan-presets', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/config/token-plan-presets')>();
  const plan: TokenPlanPreset = {
    id: 'demo',
    name: 'Demo Plan',
    category: 'token_plan',
    account: demo.account,
    modalities: {
      llm: {
        providerId: 'deepseek',
        baseUrl: 'https://plan.example.com/v1',
        apiFormat: 'openai',
        defaultModels: ['deepseek-v4-pro'],
      },
    },
  };
  return { ...original, TOKEN_PLAN_PRESETS: [plan, ...original.TOKEN_PLAN_PRESETS] };
});

class PGlitePool {
  constructor(readonly db: PGlite) {}
  async query(text: string, params?: unknown[]) {
    const result = await this.db.query(text, params);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  }
  async connect() {
    return {
      query: (text: string, params?: unknown[]) => this.query(text, params),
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
      principal: {
        ownerId: `user:${user}`,
        kind: 'user',
        roles: new Set(),
        assurance: 'verified',
      },
    };
  },
};

/** The provider: what it was asked, and what it answers next. */
const provider = {
  challenges: new Map<string, string>(),
  tokenRequests: [] as URLSearchParams[],
  revoked: [] as string[],
  device: { status: 400, body: { error: 'authorization_pending' } as Record<string, unknown> },
  onToken: undefined as undefined | (() => Promise<void>),
  issued: 0,
};

function startProvider(): Promise<Server> {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (form.get('client_id') !== 'demo-client')
      return answer(401, { error: 'unauthorized_client' });
    if (req.url === '/oauth/revoke') {
      provider.revoked.push(form.get('token')!);
      return answer(200, {});
    }
    if (req.url === '/oauth/device_authorization') {
      return answer(200, {
        device_code: 'device-secret',
        user_code: 'BCDF-GHJK',
        verification_uri: `${demo.account.origin}/device`,
        expires_in: 900,
        interval: 5,
      });
    }
    provider.tokenRequests.push(form);
    await provider.onToken?.();
    if (form.get('grant_type') === 'authorization_code') {
      const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
      const redirect = provider.challenges.get(challenge);
      if (form.get('code') !== 'good-code' || redirect !== form.get('redirect_uri')) {
        return answer(400, { error: 'invalid_grant' });
      }
    } else if (provider.device.status !== 200) {
      return answer(provider.device.status, provider.device.body);
    }
    provider.issued += 1;
    answer(200, { access_token: `demo-token-${provider.issued}`, token_type: 'Bearer' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe('connecting a token plan with an account', () => {
  let pool: PGlitePool;
  let server: Server;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    server = await startProvider();
    demo.account.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    Object.assign(provider, {
      challenges: new Map(),
      tokenRequests: [],
      revoked: [],
      device: { status: 400, body: { error: 'authorization_pending' } },
      onToken: undefined,
      issued: 0,
    });
    vi.stubEnv('DATABASE_URL', `postgres://plan-accounts-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('ACCESS_CODE', '');
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'plan-accounts-test-secret');
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({ methods: [sessionMethod] });
    (await import('@/lib/server/secret-box')).resetInstanceKeyForTests();
    await deployment();
  });

  afterEach(async () => {
    (await import('@/lib/server/identity/registry')).resetOwnerAuthenticationForTests();
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function deployment(config: Record<string, unknown> = {}) {
    (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
      layer: { source: 'deployment', config },
      legacy: false,
    } as never);
  }

  function request(path: string, body: unknown, { user = 'alice', origin = LOCAL } = {}) {
    return new NextRequest(`${origin}${path}`, {
      method: path.startsWith('/api/model-config') ? 'PUT' : 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        origin,
        'x-test-session': user,
      },
      body: JSON.stringify(body),
    });
  }

  const LOCAL = 'http://localhost:3000';
  const REMOTE = 'https://maic.example.com';

  async function connect(options?: { user?: string; origin?: string; mode?: string }) {
    const { POST } = await import('@/app/api/plan-accounts/connect/route');
    const body = { plan: 'demo', mode: options?.mode ?? 'keep' };
    const response = await POST(request('/api/plan-accounts/connect', body, options));
    const start = (await response.json()) as PlanAccountStart;
    if (response.ok && start.flow === 'browser') {
      const params = new URL(start.url).searchParams;
      provider.challenges.set(params.get('code_challenge')!, params.get('redirect_uri')!);
    }
    return { status: response.status, start };
  }

  async function attempt(attemptId: string, { cancel = false, user = 'alice' } = {}) {
    const { POST } = await import('@/app/api/plan-accounts/attempt/route');
    const response = await POST(
      request('/api/plan-accounts/attempt', { attemptId, cancel }, { user }),
    );
    return ((await response.json()) as { outcome: string }).outcome;
  }

  /** The browser arrives at 127.0.0.1, with none of the cookies or headers of the page. */
  async function callback(start: PlanAccountStart, params: Record<string, string>, plan = 'demo') {
    const { GET } = await import('@/app/oauth/[plan]/callback/route');
    const state = new URL(start.url).searchParams.get('state')!;
    const url = `http://127.0.0.1:3000/oauth/${plan}/callback?${new URLSearchParams({ state, ...params })}`;
    return GET(new NextRequest(url), { params: Promise.resolve({ plan }) });
  }

  async function settings(user = 'alice') {
    const { GET } = await import('@/app/api/model-config/route');
    const response = await GET(
      new NextRequest(`${LOCAL}/api/model-config`, { headers: { 'x-test-session': user } }),
    );
    return (await response.json()) as ModelSettingsView;
  }

  async function savedKey(user = 'alice') {
    const { readWorkspaceModelConfig } = await import('@/lib/persistence/workspace-model-config');
    const stored = await readWorkspaceModelConfig(pool as never, `user:${user}`);
    return Object.values(stored?.config.providers ?? {}).find(
      (entry) => entry.preset === 'demo' || entry.preset.endsWith('demo'),
    )?.apiKey;
  }

  const change = async (body: Record<string, unknown>) => {
    const { PUT } = await import('@/app/api/model-config/route');
    const { revision } = await settings();
    const response = await PUT(request('/api/model-config', { revision, change: body }));
    expect(response.status).toBe(200);
  };

  /** Let the next request ask the provider again without waiting out the interval. */
  const due = () => pool.query('UPDATE plan_account_sign_ins SET next_poll_at = now()');

  it('returns a browser on this machine to 127.0.0.1 and saves the credential for whoever started', async () => {
    const { start } = await connect();
    const asked = new URL(start.url);
    expect(asked.origin + asked.pathname).toBe(`${demo.account.origin}/oauth/authorize`);
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'demo-client',
      redirect_uri: 'http://127.0.0.1:3000/oauth/demo/callback',
      scope: 'models:use credits:read subscription:purchase',
      code_challenge_method: 'S256',
    });
    expect(await attempt(start.attemptId)).toBe('pending');

    const page = await callback(start, { code: 'good-code' });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('href="http://localhost:3000/"');
    expect(await attempt(start.attemptId)).toBe('connected');
    expect(await savedKey()).toBe('demo-token-1');
    expect(await savedKey('bob')).toBeUndefined();

    const view = await settings();
    expect(view.slots.find((slot) => slot.slot === 'llm')?.effective).toMatchObject({
      status: 'assigned',
      modelId: 'deepseek-v4-pro',
    });
    expect(JSON.stringify(view)).not.toContain('demo-token-1');
    const rows = await pool.query('SELECT * FROM plan_account_sign_ins');
    expect(JSON.stringify(rows.rows)).not.toContain('demo-token-1');
  });

  it('accepts a callback once, and only for the plan and sign-in it belongs to', async () => {
    const { start } = await connect();
    expect((await callback(start, { code: 'good-code' }, 'minimax')).status).toBe(404);
    expect((await callback(start, { code: 'good-code', state: 'made-up' })).status).toBe(400);
    const answers = await Promise.all([
      callback(start, { code: 'good-code' }),
      callback(start, { code: 'good-code' }),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
    expect(provider.issued).toBe(1);
  });

  it('reports a refusal, a failed exchange and an expired sign-in without saving anything', async () => {
    const denied = (await connect()).start;
    expect((await callback(denied, { error: 'access_denied' })).status).toBe(400);
    expect(await attempt(denied.attemptId)).toBe('denied');

    const failed = (await connect()).start;
    await callback(failed, { code: 'bad-code' });
    expect(await attempt(failed.attemptId)).toBe('failed');

    const expired = (await connect()).start;
    await pool.query("UPDATE plan_account_sign_ins SET expires_at = now() - interval '1 second'");
    await callback(expired, { code: 'good-code' });
    expect(await attempt(expired.attemptId)).toBe('expired');
    expect(await savedKey()).toBeUndefined();
  });

  it('gives any other browser a code, and asks the provider no faster than it allows', async () => {
    const { start } = await connect({ origin: REMOTE });
    expect(start).toMatchObject({ flow: 'code', userCode: 'BCDF-GHJK', interval: 5 });
    expect(JSON.stringify(start)).not.toContain('device-secret');

    // Asked before the interval has passed: the provider is left alone.
    expect(await attempt(start.attemptId)).toBe('pending');
    expect(provider.tokenRequests).toHaveLength(0);

    await due();
    await Promise.all([attempt(start.attemptId), attempt(start.attemptId)]);
    expect(provider.tokenRequests).toHaveLength(1);

    provider.device.body = { error: 'slow_down' };
    await due();
    expect(await attempt(start.attemptId)).toBe('pending');
    const { rows } = await pool.query('SELECT poll_seconds FROM plan_account_sign_ins');
    expect(rows[0]).toEqual({ poll_seconds: 10 });

    // Someone else's attempt is neither answered nor advanced.
    await due();
    expect(await attempt(start.attemptId, { user: 'bob' })).toBe('expired');
    expect(provider.tokenRequests).toHaveLength(2);

    provider.device.status = 200;
    expect(await attempt(start.attemptId)).toBe('connected');
    expect(await attempt(start.attemptId)).toBe('connected');
    expect(await savedKey()).toBe('demo-token-1');
  });

  it('keeps waiting while the provider is unavailable, and stops when it refuses', async () => {
    const { start } = await connect({ origin: REMOTE });
    provider.device = { status: 503, body: {} };
    await due();
    expect(await attempt(start.attemptId)).toBe('pending');
    provider.device = { status: 400, body: { error: 'access_denied' } };
    await due();
    expect(await attempt(start.attemptId)).toBe('denied');
  });

  it('gives back a credential that arrives after the sign-in was cancelled', async () => {
    const { start } = await connect({ origin: REMOTE });
    provider.device.status = 200;
    provider.onToken = async () => {
      provider.onToken = undefined;
      expect(await attempt(start.attemptId, { cancel: true })).toBe('cancelled');
    };
    await due();
    expect(await attempt(start.attemptId)).toBe('cancelled');
    expect(await savedKey()).toBeUndefined();
    expect(provider.revoked).toEqual(['demo-token-1']);
  });

  it('lets a sign-in the provider has answered run to its end when cancelled then', async () => {
    const { start } = await connect();
    provider.onToken = async () => {
      expect(await attempt(start.attemptId, { cancel: true })).toBe('pending');
    };
    expect((await callback(start, { code: 'good-code' })).status).toBe(200);
    expect(await attempt(start.attemptId)).toBe('connected');
    expect(await savedKey()).toBe('demo-token-1');
    expect(provider.revoked).toEqual([]);
  });

  it('finishes for the account when the workspace is claimed meanwhile', async () => {
    const { start } = await connect({ origin: REMOTE });
    const { rekeyPlanAccountSignIns } = await import('@/lib/persistence/plan-account-sign-ins');
    provider.device.status = 200;
    provider.onToken = async () => {
      await rekeyPlanAccountSignIns(pool as never, 'user:alice', 'user:bob');
    };
    await due();
    expect(await attempt(start.attemptId)).toBe('connected');
    expect(await attempt(start.attemptId, { user: 'bob' })).toBe('connected');
    expect(await savedKey('bob')).toBe('demo-token-1');
    expect(await savedKey()).toBeUndefined();
  });

  it('keeps a credential that was saved when a later step fails', async () => {
    const { start } = await connect();
    const query = pool.query.bind(pool);
    let step = 'waiting';
    vi.spyOn(pool, 'query').mockImplementation(async (text, params) => {
      if (step === 'saved' && text.startsWith('SELECT config')) {
        step = 'failed';
        throw new Error('connection lost');
      }
      if (/(INSERT INTO|UPDATE) workspace_model_config/.test(text)) step = 'saved';
      return query(text, params);
    });
    await callback(start, { code: 'good-code' });
    expect(step).toBe('failed');
    expect(await attempt(start.attemptId)).toBe('connected');
    expect(await savedKey()).toBe('demo-token-1');
    expect(provider.revoked).toEqual([]);
  });

  it('keeps the models already chosen unless the user agreed to replace them', async () => {
    await change({ kind: 'provider', id: 'mine', preset: 'deepseek', apiKey: 'sk-mine' });
    await change({ kind: 'slots', set: { llm: 'mine:deepseek-v4-pro' } });
    const chosen = async () =>
      (await settings()).slots.find((slot) => slot.slot === 'llm')?.assignment;

    await callback((await connect()).start, { code: 'good-code' });
    expect(await chosen()).toBe('mine:deepseek-v4-pro');
    await callback((await connect({ mode: 'overwrite' })).start, { code: 'good-code' });
    expect(await chosen()).not.toBe('mine:deepseek-v4-pro');
    // The credential the second sign-in replaced is no longer of use.
    await vi.waitFor(() => expect(provider.revoked).toEqual(['demo-token-1']));
  });

  it('revokes the credential when the plan is disconnected, not on other changes', async () => {
    await callback((await connect()).start, { code: 'good-code' });
    await change({ kind: 'slots', clear: ['llm'] });
    expect(provider.revoked).toEqual([]);
    const plan = (await settings()).providers.find((entry) => entry.presetName === 'Demo Plan')!;
    await change({ kind: 'remove-provider', id: plan.id });
    await vi.waitFor(() => expect(provider.revoked).toEqual(['demo-token-1']));
  });

  it('refuses a plan without an account, another site, and a deployment without user keys', async () => {
    const { POST } = await import('@/app/api/plan-accounts/connect/route');
    const minimax = request('/api/plan-accounts/connect', { plan: 'minimax', mode: 'keep' });
    expect((await POST(minimax)).status).toBe(400);
    const foreign = request('/api/plan-accounts/connect', { plan: 'demo', mode: 'keep' });
    foreign.headers.set('sec-fetch-site', 'cross-site');
    expect((await POST(foreign)).status).toBe(403);
    await deployment({ allowUserKeys: false });
    expect((await connect()).status).toBe(403);
  });

  it('answers 502 when the provider cannot be reached for a code', async () => {
    demo.account.origin = 'http://127.0.0.1:1';
    expect((await connect({ origin: REMOTE })).status).toBe(502);
  });
});
