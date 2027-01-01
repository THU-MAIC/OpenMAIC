/**
 * The `plans` resource over the Runtime's HTTP entry on PostgreSQL, against a
 * scripted plan (sign-in) on this machine and a scripted ChatGPT: who may sign
 * in to what, how each sign-in can end, the pages a provider sends the browser
 * back to, and that nothing secret is left in a log line, an answer, a command
 * record or a notification.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as chatGPTCallback } from '@/app/auth/callback/route';
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { GET as planCallback } from '@/app/oauth/[plan]/callback/route';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { readWorkspaceModelConfig } from '@/lib/persistence/workspace-model-config';
import { resetDiscoveryForTests } from '@/lib/server/chatgpt-plan/oauth';
import { resolveSingleUserOwnerId } from '@/lib/server/identity/single-user';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { resetInstanceKeyForTests } from '@/lib/server/secret-box';
import {
  createRuntimeClient,
  RuntimeApiError,
  type PlanSignIn,
  type RuntimeClient,
  type UpdateModelSettingsBody,
} from '@/runtime/contract/generated/sdk';
import { startRuntime } from '@/runtime/start';

import { bootKernel, SERVICE_KEY, servicePrincipal, type Kernel } from './_kernel';

const LOCAL = 'http://localhost:3000';
const REMOTE = 'https://maic.example.com';
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };
const RETIRED = { status: 403, code: 'OWNER_RETIRED' };
const PHONE = '13800138000';

const olive = TOKEN_PLAN_PRESETS.find((plan) => plan.id === 'olive')!.account!;
const oliveOrigin = olive.origin;

/** What no log line, refusal, command record or notification may hold. */
const secrets = new Set<string>();
const secret = (value: string) => {
  secrets.add(value);
  return value;
};

/** The plan's provider: what it was asked, and what it answers next. */
const freshVendor = () => ({
  challenges: new Map<string, string>(),
  tokenRequests: [] as URLSearchParams[],
  revoked: [] as string[],
  device: { status: 400, body: { error: 'authorization_pending' } as Record<string, unknown> },
  onToken: undefined as undefined | (() => Promise<void>),
  issued: [] as string[],
});
let vendor = freshVendor();
let serial = 0;
const unique = (name: string) => `${name}-${(serial += 1)}-${crypto.randomUUID()}`;

function startVendor(): Promise<Server> {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url!, 'http://x');
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!url.pathname.startsWith('/oauth/')) return answer(404, { error: 'not_found' });
    const form = new URLSearchParams(raw);
    if (form.get('client_id') !== olive.clientId) {
      return answer(401, { error: 'unauthorized_client' });
    }
    if (url.pathname === '/oauth/revoke') {
      vendor.revoked.push(form.get('token')!);
      return answer(200, {});
    }
    if (url.pathname === '/oauth/device_authorization') {
      return answer(200, {
        device_code: secret(unique('device')),
        user_code: 'BCDF-GHJK',
        verification_uri: `${olive.origin}/device`,
        expires_in: 900,
        interval: 5,
      });
    }
    vendor.tokenRequests.push(form);
    await vendor.onToken?.();
    if (form.get('grant_type') === 'authorization_code') {
      const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
      const redirect = vendor.challenges.get(challenge);
      if (!form.get('code')!.startsWith('good') || redirect !== form.get('redirect_uri')) {
        // A provider that repeats what it was sent.
        return answer(400, { error: `invalid_grant for ${form.get('code')} of ${PHONE}` });
      }
    } else if (vendor.device.status !== 200) {
      return answer(vendor.device.status, vendor.device.body);
    }
    const token = secret(unique('plan-token'));
    vendor.issued.push(token);
    answer(200, { access_token: token, token_type: 'Bearer' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** ChatGPT's auth server and model list. */
const ISSUER = 'https://auth.openai.com';
const keys = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const freshOpenAI = () => ({
  authorizations: [] as URLSearchParams[],
  revoked: 0,
  subject: 'user-1',
  scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
  away: false,
});
let openai = freshOpenAI();

vi.mock('@/lib/server/chatgpt-plan/http', () => ({
  inferenceFetch: async () =>
    Response.json({ models: [{ slug: 'plan-model', display_name: 'Plan model' }] }),
  authFetch: async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    if (pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/api/accounts/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        jwks_uri: `${ISSUER}/.well-known/jwks.json`,
        revocation_endpoint: `${ISSUER}/oauth/revoke`,
      });
    }
    if (pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    const form = new URLSearchParams(String(init?.body));
    if (pathname === '/oauth/revoke') {
      openai.revoked += 1;
      return new Response(null, { status: 200 });
    }
    if (openai.away) throw new TypeError('fetch failed');
    const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
    const asked = openai.authorizations.find((it) => it.get('code_challenge') === challenge);
    if (!asked) return Response.json({ error: `no ${form.get('code')}` }, { status: 400 });
    const idToken = await new SignJWT({ nonce: asked.get('nonce')!, email: 'learner@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(form.get('client_id')!)
      .setSubject(openai.subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(keys.privateKey);
    return Response.json({
      access_token: secret(unique('access')),
      refresh_token: secret(unique('refresh')),
      expires_in: 3600,
      scope: openai.scope,
      id_token: secret(idToken),
    });
  },
}));

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code, message } = error as RuntimeApiError;
  for (const value of secrets) expect(message).not.toContain(value);
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('plans over the Runtime entry', () => {
  let kernel: Kernel;
  let server: Server;
  let logged: string[];

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_plans_test');
    server = await startVendor();
  });
  afterAll(async () => {
    olive.origin = oliveOrigin;
    server?.closeAllConnections();
    if (server) await new Promise((resolve) => server.close(resolve));
    await kernel?.close();
  });

  beforeEach(() => {
    vendor = freshVendor();
    openai = freshOpenAI();
    olive.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    secrets.clear();
    secret(PHONE);
    logged = [];
    for (const method of ['debug', 'log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));
      });
    }
    vi.stubEnv('LOG_LEVEL', 'debug');
    vi.stubEnv('ACCESS_CODE', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'plans-test-secret');
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
    // Where the callback pages find the Runtime.
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    resetInstanceKeyForTests();
    resetDiscoveryForTests();
    deployment();
  });

  /** After every scenario: what may not be written down was not. */
  afterEach(async () => {
    const { rows: commands } = await kernel.pool.query('SELECT * FROM runtime_commands');
    // Only a change of the model settings is a command, and it is recorded as a hash.
    expect(commands.filter((command) => command.resource_type !== 'model-settings')).toEqual([]);
    const { rows: revisions } = await kernel.pool.query('SELECT * FROM resource_revisions');
    const written = [...logged, JSON.stringify(commands), JSON.stringify(revisions)].join('\n');
    for (const value of secrets) {
      expect(written).not.toContain(value);
      expect(written).not.toContain(encodeURIComponent(value));
    }
    setDeploymentConfigForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function deployment(config?: Record<string, unknown>) {
    setDeploymentConfigForTests({
      layer: config ? { source: 'deployment', config } : null,
      legacy: false,
      notices: [],
    } as never);
  }

  const owner = () => unique('user');
  const visitor = () => `anon:${crypto.randomUUID()}`;

  /** The address the provider sends the browser to. */
  function returned(start: PlanSignIn, params: Record<string, string>) {
    const asked = new URL(start.url).searchParams;
    if (params.code) secret(params.code);
    const state = secret(asked.get('state')!);
    return `${asked.get('redirect_uri')}?${new URLSearchParams({ state, ...params })}`;
  }
  const good = () => ({ code: unique('good') });

  async function start(
    client: RuntimeClient,
    body: { origin?: string; slots?: 'keep' | 'overwrite'; locale?: string } = { origin: LOCAL },
  ) {
    const answer = await client.startPlanSignIn({ plan: 'olive', body });
    if (answer.flow === 'browser') {
      const params = new URL(answer.url).searchParams;
      secret(params.get('state')!);
      vendor.challenges.set(params.get('code_challenge')!, params.get('redirect_uri')!);
    }
    return answer;
  }
  const outcomeOf = async (client: RuntimeClient, { attemptId }: PlanSignIn, plan = 'olive') =>
    (await client.checkPlanSignIn({ plan, attemptId })).outcome;
  const cancel = async (client: RuntimeClient, { attemptId }: PlanSignIn, plan = 'olive') =>
    (await client.cancelPlanSignIn({ plan, attemptId })).outcome;

  /** The browser arrives at 127.0.0.1, with none of the cookies of the page it left. */
  const callback = (address: string, plan = 'olive') =>
    planCallback(new NextRequest(address), { params: Promise.resolve({ plan }) });

  async function savedKey(ownerId: string) {
    const stored = await readWorkspaceModelConfig(kernel.pool, ownerId);
    return Object.values(stored?.config.providers ?? {}).find(
      ({ preset }) => preset === tokenPlanPresetId('olive'),
    )?.apiKey;
  }
  const attempts = async (ownerId: string) =>
    (await kernel.pool.query('SELECT * FROM plan_account_sign_ins WHERE owner_id = $1', [ownerId]))
      .rows;
  /** Let the next check ask the provider again without waiting out the interval. */
  const due = () => kernel.pool.query('UPDATE plan_account_sign_ins SET next_poll_at = now()');

  const claim = async (from: string, into: string) => {
    await claimOwner(from, into, { toKind: 'user' });
  };

  /** Another Runtime process on the same database, for one half of a scenario. */
  async function anotherRuntime(ownerId: string) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-plans-'));
    const handle = await startRuntime({
      workers: false,
      env: {
        OPENMAIC_RUNTIME_CONNECTION_FILE: path.join(directory, 'connection.json'),
        OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
      },
    });
    const client = createRuntimeClient({
      baseUrl: handle.url,
      token: SERVICE_KEY,
      principal: servicePrincipal(ownerId),
    });
    const stop = async () => {
      await handle.close();
      fs.rmSync(directory, { recursive: true, force: true });
    };
    return { client, stop };
  }

  it('lists the resource among its features', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('plans');
  });

  describe('signing in to a plan of one owner', () => {
    it('returns a browser on this machine to 127.0.0.1 and saves the credential for whoever started', async () => {
      const [alice, bob] = [owner(), owner()];
      const client = kernel.as(alice);
      const signIn = await start(client, { origin: LOCAL, locale: 'zh-CN' });
      const asked = new URL(signIn.url);
      expect(asked.origin + asked.pathname).toBe(`${olive.origin}/oauth/authorize`);
      expect(Object.fromEntries(asked.searchParams)).toMatchObject({
        response_type: 'code',
        client_id: olive.clientId,
        redirect_uri: 'http://127.0.0.1:3000/oauth/olive/callback',
        scope: olive.scope,
        code_challenge_method: 'S256',
      });
      expect(await outcomeOf(client, signIn)).toBe('pending');

      const page = await callback(returned(signIn, good()));
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('lang="zh-CN"');
      expect(html).toContain('href="http://localhost:3000/"');
      expect(await outcomeOf(client, signIn)).toBe('connected');
      expect(await savedKey(alice)).toBe(vendor.issued[0]);
      expect(await savedKey(bob)).toBeUndefined();
      expect(JSON.stringify(await attempts(alice))).not.toContain(vendor.issued[0]);
    });

    it('serves a visitor whose id is as new as the request', async () => {
      const guest = visitor();
      const client = createRuntimeClient({
        baseUrl: kernel.connection.url,
        token: SERVICE_KEY,
        principal: { ...servicePrincipal(guest), assurance: 'minted' },
      });
      const signIn = await start(client);
      expect((await callback(returned(signIn, good()))).status).toBe(200);
      expect(await savedKey(guest)).toBe(vendor.issued[0]);
    });

    it('starts no code sign-in for a browser that does not keep its owner cookie', async () => {
      const guest = visitor();
      const unkept = createRuntimeClient({
        baseUrl: kernel.connection.url,
        token: SERVICE_KEY,
        principal: { ...servicePrincipal(guest), assurance: 'minted' },
      });
      // Every request would be another owner, for whom the attempt has "expired".
      for (const origin of ['http://app.example.test:3000', undefined]) {
        await expect(
          unkept.startPlanSignIn({ plan: 'olive', body: { origin } }),
        ).rejects.toMatchObject({ status: 409, code: 'COOKIES_NOT_KEPT' });
      }
      expect(await attempts(guest)).toEqual([]);

      // The same address with the cookie kept: a code, and it stays pending.
      const kept = kernel.as(guest);
      const signIn = await kept.startPlanSignIn({
        plan: 'olive',
        body: { origin: 'http://app.example.test:3000' },
      });
      expect(signIn.flow).toBe('code');
      expect(await outcomeOf(kept, signIn)).toBe('pending');
      await due();
      expect(await outcomeOf(kept, signIn)).toBe('pending');
    });

    it('accepts a callback once, and only for the plan and sign-in it belongs to', async () => {
      const client = kernel.as(owner());
      const signIn = await start(client);
      const address = returned(signIn, good());
      expect((await callback(address, 'minimax')).status).toBe(404);
      const forged = new URL(address);
      forged.searchParams.set('state', 'made-up');
      const unknown = await callback(forged.href);
      expect(unknown.status).toBe(400);
      // Nothing about whose sign-in waits, or where it came from.
      expect(await unknown.text()).not.toContain('localhost:3000');
      const answers = await Promise.all([callback(address), callback(address)]);
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
      expect(vendor.issued).toHaveLength(1);
      expect(await client.completePlanSignIn({ plan: 'olive', body: { address } })).toEqual({
        outcome: 'expired',
      });
    });

    it('takes an address handed over for an attempt from its owner alone', async () => {
      const alice = owner();
      const client = kernel.as(alice);
      const signIn = await start(client);
      const address = returned(signIn, good());
      const { attemptId } = signIn;
      const hand = (by: RuntimeClient, body: { address: string; attemptId?: string }) =>
        by.completePlanSignIn({ plan: 'olive', body });
      expect(await hand(kernel.as(owner()), { address, attemptId })).toEqual({
        outcome: 'expired',
      });
      expect(await hand(client, { address, attemptId: 'another' })).toEqual({ outcome: 'expired' });
      expect(await hand(client, { address: 'not an address', attemptId })).toEqual({
        outcome: 'expired',
      });
      expect(vendor.tokenRequests).toEqual([]);
      expect(await hand(client, { address, attemptId })).toMatchObject({ outcome: 'connected' });
      expect(await savedKey(alice)).toBe(vendor.issued[0]);
    });

    it('reports a refusal, a failed exchange and an expired sign-in without saving anything', async () => {
      const alice = owner();
      const client = kernel.as(alice);
      const denied = await start(client);
      expect((await callback(returned(denied, { error: 'access_denied' }))).status).toBe(400);
      expect(await outcomeOf(client, denied)).toBe('denied');

      const failed = await start(client);
      await callback(returned(failed, { code: unique('bad') }));
      expect(await outcomeOf(client, failed)).toBe('failed');
      expect(logged.join('\n')).toContain('HTTP 400 (no error code)');

      const expired = await start(client);
      await kernel.pool.query(
        "UPDATE plan_account_sign_ins SET expires_at = now() - interval '1 second'",
      );
      await callback(returned(expired, good()));
      expect(await outcomeOf(client, expired)).toBe('expired');
      expect(await savedKey(alice)).toBeUndefined();
    });

    it('gives any other browser a code, and asks the provider no faster than it allows', async () => {
      const alice = owner();
      const client = kernel.as(alice);
      const signIn = await start(client, { origin: REMOTE });
      expect(signIn).toMatchObject({ flow: 'code', userCode: 'BCDF-GHJK', interval: 5 });
      for (const value of secrets) expect(JSON.stringify(signIn)).not.toContain(value);

      // Asked before the interval has passed: the provider is left alone.
      expect(await outcomeOf(client, signIn)).toBe('pending');
      expect(vendor.tokenRequests).toHaveLength(0);

      await due();
      await Promise.all([outcomeOf(client, signIn), outcomeOf(client, signIn)]);
      expect(vendor.tokenRequests).toHaveLength(1);

      vendor.device.body = { error: 'slow_down' };
      await due();
      expect(await outcomeOf(client, signIn)).toBe('pending');
      expect((await attempts(alice))[0]).toMatchObject({ poll_seconds: 10 });

      // Someone else's attempt, or another plan's, is neither answered nor advanced nor ended.
      await due();
      const other = kernel.as(owner());
      expect(await outcomeOf(other, signIn)).toBe('expired');
      expect(await cancel(other, signIn)).toBe('expired');
      expect(await refusal(outcomeOf(client, signIn, 'minimax'))).toEqual(NOT_FOUND);
      expect(vendor.tokenRequests).toHaveLength(2);

      vendor.device.status = 200;
      expect(await outcomeOf(client, signIn)).toBe('connected');
      expect(await outcomeOf(client, signIn)).toBe('connected');
      expect(await savedKey(alice)).toBe(vendor.issued[0]);
    });

    it.each([
      ['https://localhost:3000'],
      ['http://localhost.example.com:3000'],
      ['http://192.168.1.20:3000'],
      ['not an origin'],
      [undefined],
    ])('sends no browser back to %s', async (origin) => {
      const signIn = await start(kernel.as(owner()), origin === undefined ? {} : { origin });
      expect(signIn.flow).toBe('code');
    });

    it('keeps waiting while the provider is away, and stops when it refuses', async () => {
      const client = kernel.as(owner());
      const signIn = await start(client, { origin: REMOTE });
      vendor.device = { status: 503, body: {} };
      await due();
      expect(await outcomeOf(client, signIn)).toBe('pending');
      const { origin } = olive;
      olive.origin = 'http://127.0.0.1:1';
      await due();
      expect(await outcomeOf(client, signIn)).toBe('pending');
      expect(await refusal(start(kernel.as(owner()), { origin: REMOTE }))).toEqual({
        status: 502,
        code: 'PROVIDER_UNREACHABLE',
      });
      olive.origin = origin;
      vendor.device = { status: 400, body: { error: 'access_denied' } };
      await due();
      expect(await outcomeOf(client, signIn)).toBe('denied');
    });

    it('gives back a credential that arrives after the sign-in was cancelled', async () => {
      const alice = owner();
      const client = kernel.as(alice);
      const signIn = await start(client, { origin: REMOTE });
      vendor.device.status = 200;
      vendor.onToken = async () => {
        vendor.onToken = undefined;
        expect(await cancel(client, signIn)).toBe('cancelled');
      };
      await due();
      expect(await outcomeOf(client, signIn)).toBe('cancelled');
      expect(await savedKey(alice)).toBeUndefined();
      expect(vendor.revoked).toEqual(vendor.issued);
    });

    it('lets a sign-in the provider has answered run to its end when cancelled then', async () => {
      const alice = owner();
      const client = kernel.as(alice);
      const signIn = await start(client);
      vendor.onToken = async () => {
        expect(await cancel(client, signIn)).toBe('pending');
      };
      expect((await callback(returned(signIn, good()))).status).toBe(200);
      expect(await outcomeOf(client, signIn)).toBe('connected');
      expect(await savedKey(alice)).toBe(vendor.issued[0]);
      expect(vendor.revoked).toEqual([]);
    });

    it('finishes for the account a visitor was claimed into meanwhile', async () => {
      const [guest, account] = [visitor(), owner()];
      const signIn = await start(kernel.as(guest), { origin: REMOTE });
      vendor.device.status = 200;
      vendor.onToken = () => claim(guest, account);
      await due();
      expect(await outcomeOf(kernel.as(guest), signIn)).toBe('connected');
      expect(await refusal(outcomeOf(kernel.as(guest), signIn))).toEqual(RETIRED);
      expect(await outcomeOf(kernel.as(account), signIn)).toBe('connected');
      expect(await savedKey(account)).toBe(vendor.issued[0]);
      expect(await savedKey(guest)).toBeUndefined();
    });

    it('finishes in the browser that comes back after the claim, and refuses the retired owner', async () => {
      const [guest, account] = [visitor(), owner()];
      const signIn = await start(kernel.as(guest));
      await claim(guest, account);
      const retired = kernel.as(guest);
      const address = returned(signIn, good());
      expect(await refusal(start(retired))).toEqual(RETIRED);
      expect(await refusal(cancel(retired, signIn))).toEqual(RETIRED);
      expect(
        await refusal(
          retired.completePlanSignIn({
            plan: 'olive',
            body: { address, attemptId: signIn.attemptId },
          }),
        ),
      ).toEqual(RETIRED);
      expect((await callback(address)).status).toBe(200);
      expect(await savedKey(account)).toBe(vendor.issued[0]);
      expect(await attempts(guest)).toEqual([]);
    });

    it('goes on after the Runtime was started again', async () => {
      const alice = owner();
      const first = await anotherRuntime(alice);
      const signIn = await start(first.client);
      await first.stop();
      expect((await callback(returned(signIn, good()))).status).toBe(200);
      expect(await outcomeOf(kernel.as(alice), signIn)).toBe('connected');

      const second = await anotherRuntime(alice);
      const code = await start(second.client, { origin: REMOTE });
      await second.stop();
      vendor.device.status = 200;
      await due();
      expect(await outcomeOf(kernel.as(alice), code)).toBe('connected');
      expect(await savedKey(alice)).toBe(vendor.issued[1]);
    });

    it('shows the failed page while the Runtime is away, and can be opened again', async () => {
      const client = kernel.as(owner());
      const signIn = await start(client);
      const address = returned(signIn, good());
      vi.stubEnv('OPENMAIC_RUNTIME_URL', 'http://127.0.0.1:1');
      const page = await callback(address);
      expect(page.status).toBe(400);
      expect(await page.text()).toContain(zhCN.errors.RUNTIME_UNAVAILABLE);
      vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
      expect((await callback(address)).status).toBe(200);
      expect(await outcomeOf(client, signIn)).toBe('connected');
    });

    it('keeps a credential that was saved when a later step fails', async () => {
      const alice = owner();
      const client = kernel.as(alice);
      const signIn = await start(client);
      const query = kernel.pool.query.bind(kernel.pool) as (...args: unknown[]) => unknown;
      let step = 'waiting';
      vi.spyOn(kernel.pool, 'query').mockImplementation(((...args: unknown[]) => {
        const text = String(args[0]);
        if (step === 'saved' && text.startsWith('SELECT config')) {
          step = 'failed';
          return Promise.reject(new Error('connection lost'));
        }
        return query(...args);
      }) as never);
      const onClient = Client.prototype.query as (...args: unknown[]) => unknown;
      vi.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: Client,
        ...args: unknown[]
      ) {
        if (/(INSERT INTO|UPDATE) workspace_model_config/.test(String(args[0]))) step = 'saved';
        return onClient.apply(this, args);
      } as never);
      await callback(returned(signIn, good()));
      expect(step).toBe('failed');
      expect(await outcomeOf(client, signIn)).toBe('connected');
      expect(await savedKey(alice)).toBe(vendor.issued[0]);
      expect(vendor.revoked).toEqual([]);
    });

    describe('and the model settings', () => {
      const alice = 'user:settings';
      beforeEach(async () => {
        await kernel.pool.query('DELETE FROM workspace_model_config WHERE owner_id = $1', [alice]);
      });
      const settings = () => kernel.as(alice).getModelSettings();
      const change = async (body: UpdateModelSettingsBody['change']) => {
        const { seq: expectedSeq } = await settings();
        await kernel.as(alice).updateModelSettings({
          idempotencyKey: randomUUID(),
          body: { expectedSeq, change: body },
        });
      };
      const connect = async (slots?: 'keep' | 'overwrite') =>
        callback(
          returned(
            await start(kernel.as(alice), { origin: LOCAL, ...(slots && { slots }) }),
            good(),
          ),
        );

      it('sets the models of the plan, and shows no credential', async () => {
        await connect();
        const view = await settings();
        expect(view.slots.find(({ slot }) => slot === 'llm')?.effective).toMatchObject({
          status: 'assigned',
          modelId: 'olive-chat',
        });
        expect(JSON.stringify(view)).not.toContain(vendor.issued[0]);
      });

      it('keeps the models already chosen unless the user agreed to replace them', async () => {
        await change({ kind: 'provider', id: 'mine', preset: 'deepseek', apiKey: 'sk-mine' });
        await change({ kind: 'slots', set: { llm: 'mine:deepseek-v4-pro' } });
        const chosen = async () =>
          (await settings()).slots.find(({ slot }) => slot === 'llm')?.assignment;
        await connect();
        expect(await chosen()).toBe('mine:deepseek-v4-pro');
        await connect('overwrite');
        expect(await chosen()).not.toBe('mine:deepseek-v4-pro');
        // The credential the second sign-in replaced is no longer of use.
        await vi.waitFor(() => expect(vendor.revoked).toEqual([vendor.issued[0]]));
      });

      it('revokes the credential when the plan is disconnected, not on other changes', async () => {
        await connect();
        await change({ kind: 'slots', clear: ['llm'] });
        expect(vendor.revoked).toEqual([]);
        const plan = (await settings()).providers.find(
          ({ preset }) => preset === tokenPlanPresetId('olive'),
        )!;
        await change({ kind: 'remove-provider', id: plan.id });
        await vi.waitFor(() => expect(vendor.revoked).toEqual(vendor.issued));
      });
    });

    it('knows no plan without an account, and refuses one the deployment does not offer', async () => {
      const client = kernel.as(owner());
      for (const plan of ['minimax', 'nothing']) {
        expect(await refusal(client.startPlanSignIn({ plan, body: {} }))).toEqual(NOT_FOUND);
        expect(
          await refusal(client.completePlanSignIn({ plan, body: { address: LOCAL } })),
        ).toEqual(NOT_FOUND);
      }
      // Read and disconnected with the model settings.
      expect(await refusal(client.getPlanConnection({ plan: 'olive' }))).toEqual(NOT_FOUND);
      deployment({ allowUserKeys: false });
      expect(await refusal(start(client))).toEqual({
        status: 403,
        code: 'PROVIDERS_NOT_ALLOWED',
      });
      deployment({ allowUserKeys: true, allowAccountPlans: false });
      expect(await refusal(start(client))).toEqual({
        status: 403,
        code: 'PROVIDERS_NOT_ALLOWED',
      });
    });
  });

  describe('signing in with ChatGPT', () => {
    const plan = CHATGPT_PLAN_PROVIDER_ID;
    let client: RuntimeClient;
    beforeEach(async () => {
      vi.stubEnv('OPENMAIC_CHATGPT_PLAN_ENABLED', 'true');
      vi.stubEnv('OWNER_SINGLE_USER', 'true');
      client = kernel.as(resolveSingleUserOwnerId()!);
      await client.getPlanConnection({ plan });
      await kernel.pool.query('TRUNCATE chatgpt_plan_sign_ins, chatgpt_plan_connection');
    });

    async function begin(origin = LOCAL, locale?: string) {
      const signIn = await client.startPlanSignIn({ plan, body: { origin, locale } });
      const params = new URL(signIn.url).searchParams;
      openai.authorizations.push(params);
      secret(params.get('state')!);
      return signIn;
    }
    const approved = () => ({ ...good(), client_id: 'client-issued' });
    const page = async (address: string) => {
      const response = await chatGPTCallback(new NextRequest(address));
      return { status: response.status, html: await response.text() };
    };
    const connect = async () => page(returned(await begin(), approved()));

    it('connects by the page the browser comes back to, without its cookies, and disconnects', async () => {
      const signIn = await begin(LOCAL, 'zh-TW');
      expect(signIn.flow).toBe('browser');
      expect(new URL(signIn.url).searchParams.get('redirect_uri')).toBe(
        'http://127.0.0.1:3000/auth/callback',
      );
      expect(await outcomeOf(client, signIn, plan)).toBe('pending');
      const address = returned(signIn, approved());
      const { html } = await page(address);
      expect(html).toContain('lang="zh-TW"');
      expect(html).toContain('href="http://localhost:3000');
      for (const value of secrets) expect(html).not.toContain(value);
      expect(await outcomeOf(client, signIn, plan)).toBe('connected');
      expect(await client.getPlanConnection({ plan })).toEqual({
        available: true,
        state: 'connected',
        email: 'learner@example.com',
        noticeAcknowledged: false,
      });
      // Used once.
      expect(await client.completePlanSignIn({ plan, body: { address } })).toEqual({
        outcome: 'expired',
      });

      expect((await client.acknowledgePlanNotice({ plan })).noticeAcknowledged).toBe(true);
      expect(await refusal(client.forgetPlanRegistration({ plan }))).toEqual({
        status: 409,
        code: 'INVALID_REQUEST',
      });
      expect(await client.disconnectPlan({ plan })).toEqual({ revoked: true });
      expect(openai.revoked).toBe(1);
      expect(await client.getPlanConnection({ plan })).toMatchObject({
        state: 'disconnected',
        canForgetRegistration: true,
      });
      const forgotten = await client.forgetPlanRegistration({ plan });
      expect(forgotten.canForgetRegistration).toBeUndefined();
    });

    it('takes the pasted address of its own attempt only', async () => {
      const signIn = await begin(REMOTE);
      expect(signIn.flow).toBe('paste');
      const { attemptId } = signIn;
      const address = returned(signIn, approved());
      const paste = (body: { address: string; attemptId: string }) =>
        client.completePlanSignIn({ plan, body });
      const invalid = { outcome: 'invalid-callback' };
      expect(await paste({ address: 'not an address', attemptId })).toEqual(invalid);
      expect(await paste({ address, attemptId: 'another' })).toEqual(invalid);
      expect(await outcomeOf(client, signIn, plan)).toBe('pending');
      expect(await paste({ address: ` ${address} `, attemptId })).toEqual({
        outcome: 'connected',
      });

      const moved = await begin(REMOTE);
      const elsewhere = new URL(returned(moved, approved()));
      elsewhere.port = '1';
      expect(await paste({ address: elsewhere.href, attemptId: moved.attemptId })).toEqual(invalid);
      expect(await outcomeOf(client, moved, plan)).toBe('invalid-callback');
    });

    it('names a denial, a cancellation, an expiry, declined usage, another account and a failure', async () => {
      const denied = await begin();
      await page(returned(denied, { error: 'access_denied' }));
      expect(await outcomeOf(client, denied, plan)).toBe('denied');

      const cancelled = await begin();
      expect(await cancel(client, cancelled, plan)).toBe('cancelled');
      await page(returned(cancelled, approved()));
      expect(await outcomeOf(client, cancelled, plan)).toBe('cancelled');

      const expired = await begin();
      await kernel.pool.query(
        "UPDATE chatgpt_plan_sign_ins SET expires_at = now() - interval '1 second'",
      );
      await page(returned(expired, approved()));
      expect(await outcomeOf(client, expired, plan)).toBe('expired');

      const away = await begin();
      openai.away = true;
      await page(returned(away, approved()));
      expect(await outcomeOf(client, away, plan)).toBe('failed');
      openai.away = false;

      openai.scope = 'openid profile email offline_access';
      const declined = await begin();
      await page(returned(declined, approved()));
      expect(await outcomeOf(client, declined, plan)).toBe('sharing-disabled');

      openai.subject = 'user-2';
      const other = await begin();
      await page(returned(other, approved()));
      expect(await outcomeOf(client, other, plan)).toBe('account-mismatch');
    });

    it('is for the owner of the personal installation, whoever else asks', async () => {
      const signIn = await begin(REMOTE);
      const { attemptId } = signIn;
      const address = returned(signIn, approved());
      const denied = { status: 403, code: 'PROVIDER_DISABLED' };
      for (const stranger of [kernel.as(owner()), kernel.as(visitor())]) {
        const calls = [
          stranger.getPlanConnection({ plan }),
          stranger.listPlanModels({ plan }),
          stranger.startPlanSignIn({ plan, body: { origin: LOCAL } }),
          stranger.checkPlanSignIn({ plan, attemptId }),
          stranger.cancelPlanSignIn({ plan, attemptId }),
          stranger.completePlanSignIn({ plan, body: { address, attemptId } }),
          stranger.acknowledgePlanNotice({ plan }),
          stranger.forgetPlanRegistration({ plan }),
          stranger.disconnectPlan({ plan }),
        ];
        for (const result of await Promise.all(calls.map(refusal))) expect(result).toEqual(denied);
      }
      expect(await outcomeOf(client, signIn, plan)).toBe('pending');
    });

    it('says why it is not offered, and starts nothing then', async () => {
      vi.stubEnv('OPENMAIC_CHATGPT_PLAN_ENABLED', '');
      expect(await client.getPlanConnection({ plan })).toMatchObject({
        available: false,
        reason: 'disabled',
      });
      expect(await refusal(client.startPlanSignIn({ plan, body: {} }))).toEqual({
        status: 403,
        code: 'PROVIDER_DISABLED',
      });
    });

    it('asks a disconnected owner to connect before it lists models', async () => {
      const error = await client.listPlanModels({ plan }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        // Not 401, which would be about the caller of the Runtime itself.
        status: 403,
        code: 'PROVIDER_ACTION_REQUIRED',
        reason: 'not-connected',
        messageKey: 'settings.chatgptPlan.connectInSettings',
      });
    });

    it('goes on after the Runtime was started again', async () => {
      const first = await anotherRuntime(resolveSingleUserOwnerId()!);
      const signIn = await first.client.startPlanSignIn({ plan, body: { origin: LOCAL } });
      openai.authorizations.push(new URL(signIn.url).searchParams);
      await first.stop();
      await page(returned(signIn, approved()));
      expect(await outcomeOf(client, signIn, plan)).toBe('connected');
      expect((await connect()).html).toContain('localhost:3000');
    });
  });
});
