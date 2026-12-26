/**
 * The model settings and the sandbox settings over the Runtime entry, on
 * PostgreSQL: who may read and change them, and that no key ever leaves.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Value } from 'typebox/value';

import { ModelSettings as ModelSettingsSchema } from '@/runtime/contract';
import {
  createRuntimeClient,
  RuntimeApiError,
  type ModelSettings,
  type ModelSettingsChange,
  type NotificationFrame,
  type Principal,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';

import {
  bootKernel,
  framesUntil,
  MODEL_CONFIG,
  SERVICE_KEY,
  servicePrincipal,
  type Kernel,
} from './_kernel';

/** Made up; what every test here looks for where it must not be. */
const KEY = 'sk-made-up-key-that-must-not-leak';
const provider = (id = 'mine'): ModelSettingsChange => ({
  kind: 'provider',
  id,
  preset: 'deepseek',
  apiKey: KEY,
});
const llm = (value: string | null): ModelSettingsChange => ({ kind: 'slots', set: { llm: value } });

let serial = 0;
const owner = () => `settings-owner-${(serial += 1)}`;
const visitor = () => `anon:${crypto.randomUUID()}`;
const newKey = () => `key-${(serial += 1)}`;
const slotOf = ({ slots }: ModelSettings, id: string) => slots.find(({ slot }) => slot === id)!;

const change = (
  client: RuntimeClient,
  expectedSeq: number,
  edit: ModelSettingsChange,
  key?: string,
) =>
  client.updateModelSettings({
    idempotencyKey: key ?? newKey(),
    body: { expectedSeq, change: edit },
  });

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  expect(JSON.stringify(error)).not.toContain(KEY);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('settings over the Runtime entry', () => {
  let kernel: Kernel;
  const written: string[] = [];

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_model_settings_test');
  });
  beforeEach(() => {
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'model-settings-test-secret-only');
    vi.stubEnv('OWNER_SINGLE_USER', undefined);
    setDeploymentConfigForTests(MODEL_CONFIG);
    written.length = 0;
    for (const method of ['debug', 'log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        written.push(args.map((arg) => String(arg?.stack ?? arg)).join(' '));
      });
    }
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
      vi.spyOn(stream, 'write').mockImplementation(((...args: unknown[]) => {
        written.push(String(args[0]));
        return write(...args);
      }) as typeof stream.write);
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    expect(written.join('\n')).not.toContain(KEY);
  });
  afterAll(async () => {
    setDeploymentConfigForTests();
    await kernel?.close();
  });

  const as = (principal: Partial<Principal> & { ownerId: string }) =>
    createRuntimeClient({
      baseUrl: kernel.connection.url,
      token: SERVICE_KEY,
      principal: { ...servicePrincipal(principal.ownerId), ...principal },
    });

  const recorded = async (ownerId: string) =>
    (await kernel.pool.query('SELECT * FROM runtime_commands WHERE owner_id = $1', [ownerId])).rows;

  it('is listed among the features', async () => {
    expect((await kernel.as(owner()).getCapabilities()).features).toContain('model-settings');
  });

  it('saves a provider, and holds its key back from answers, commands and the log', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const before = await client.getModelSettings();
    expect(before.seq).toBe(0);
    const receipt = await change(client, 0, provider());
    expect(receipt).toMatchObject({
      duplicate: false,
      resource: { type: 'model-settings', id: 'model-settings' },
      seq: 1,
    });
    const after = await client.getModelSettings();
    expect(Value.Check(ModelSettingsSchema, after)).toBe(true);
    expect(after.seq).toBe(1);
    expect(after.providers.find(({ id }) => id === 'mine')).toMatchObject({
      source: 'workspace',
      key: { set: true },
    });
    expect(JSON.stringify([receipt, after])).not.toContain(KEY);

    const commands = await recorded(ownerId);
    expect(commands).toHaveLength(1);
    expect(JSON.stringify(commands)).not.toContain(KEY);
    const { rows } = await kernel.pool.query(
      'SELECT * FROM workspace_model_config WHERE owner_id = $1',
      [ownerId],
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  it('applies a command once per key', async () => {
    const client = kernel.as(owner());
    const receipt = await change(client, 0, provider(), 'once');
    await change(client, 1, llm('mine:deepseek-v4-pro'));
    // The settings have moved on; the repeat still answers as it did.
    expect(await change(client, 0, provider(), 'once')).toEqual({ ...receipt, duplicate: true });
    expect((await client.getModelSettings()).seq).toBe(2);
    expect(await refusal(change(client, 0, provider('other'), 'once'))).toEqual({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('refuses a change of settings that changed since, and gives the key back', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    await change(client, 0, provider());
    expect(await refusal(change(client, 0, provider('late'), 'late'))).toEqual({
      status: 409,
      code: 'CONFLICT',
    });
    expect(await recorded(ownerId)).toHaveLength(1);
    expect(await change(client, 1, provider('late'), 'late')).toMatchObject({
      duplicate: false,
      seq: 2,
    });
  });

  it('lets one of two changes made at once win', async () => {
    const client = kernel.as(owner());
    const outcomes = await Promise.allSettled([
      change(client, 0, provider('first')),
      change(client, 0, provider('second')),
    ]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = outcomes.find(({ status }) => status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409, code: 'CONFLICT' });
    const { providers } = await client.getModelSettings();
    expect(providers.filter(({ source }) => source === 'workspace')).toHaveLength(1);
  });

  it('refuses what a slot cannot take', async () => {
    const layer = MODEL_CONFIG.layer;
    setDeploymentConfigForTests({
      ...MODEL_CONFIG,
      layer: { ...layer, config: { ...layer.config, lock: ['llm'] } },
    });
    const client = kernel.as(owner());
    expect(slotOf(await client.getModelSettings(), 'llm').locked).toBe(true);
    expect(await refusal(change(client, 0, llm(null)))).toEqual({
      status: 409,
      code: 'SLOT_LOCKED',
    });
    const unknown: ModelSettingsChange = { kind: 'slots', set: { nothing: null } };
    expect(await refusal(change(client, 0, unknown))).toEqual({
      status: 400,
      code: 'UNKNOWN_SLOT',
    });
    const malformed = { kind: 'slots', extra: KEY } as unknown as ModelSettingsChange;
    expect((await refusal(change(client, 0, malformed))).status).toBe(400);
    expect((await client.getModelSettings()).seq).toBe(0);
  });

  it("does not know another owner's provider", async () => {
    await change(kernel.as(owner()), 0, provider('theirs'));
    const client = kernel.as(owner());
    const { providers } = await client.getModelSettings();
    expect(providers.map(({ id }) => id)).not.toContain('theirs');
    const body = { capability: 'chat' as const, model: 'deepseek-v4-pro' };
    for (const call of [
      () => client.checkProvider({ id: 'theirs', body }),
      () => client.listProviderModels({ id: 'theirs' }),
    ]) {
      const { status } = await refusal(call());
      expect([400, 404]).toContain(status);
    }
    expect(await client.getProviderQuota({ id: 'theirs' })).toEqual({ status: 'unavailable' });
  });

  it('shows a slot that names a removed provider as invalid, and tests nothing for it', async () => {
    const client = kernel.as(owner());
    await change(client, 0, provider());
    await change(client, 1, llm('mine:deepseek-v4-pro'));
    expect(slotOf(await client.getModelSettings(), 'llm').effective).toMatchObject({
      status: 'assigned',
      providerId: 'mine',
    });
    // As an older version or a direct write left it: the slot stays behind.
    await kernel.pool.query(
      `UPDATE workspace_model_config SET config = jsonb_set(config, '{providers}', '{}')
        WHERE config->'providers' ? 'mine' AND config->'slots'->>'llm' = 'mine:deepseek-v4-pro'`,
    );
    const settings = await client.getModelSettings();
    expect(Value.Check(ModelSettingsSchema, settings)).toBe(true);
    expect(slotOf(settings, 'llm').effective.status).toBe('invalid');
    const body = { capability: 'chat' as const, model: 'deepseek-v4-pro' };
    expect((await refusal(client.checkProvider({ id: 'mine', body }))).status).toBe(400);
  });

  it('moves with a claim, and refuses the retired owner', async () => {
    const [anonymous, account] = [visitor(), owner()];
    const client = kernel.as(anonymous);
    await change(client, 0, provider(), 'before');
    await claimOwner(anonymous, account, { toKind: 'user' });

    const { providers } = await kernel.as(account).getModelSettings();
    expect(providers.map(({ id }) => id)).toContain('mine');
    const body = { capability: 'chat' as const, model: 'deepseek-v4-pro' };
    for (const call of [
      () => client.getModelSettings(),
      () => change(client, 0, provider(), 'before'),
      () => client.checkProvider({ id: 'mine', body }),
      () => client.listProviderModels({ id: 'mine' }),
      () => client.getProviderQuota({ id: 'mine' }),
      () => client.getSandboxSettings(),
    ]) {
      expect(await refusal(call())).toEqual({ status: 403, code: 'OWNER_RETIRED' });
    }
  });

  it('answers an owner that its request created without settings of its own', async () => {
    const client = as({ ownerId: visitor(), assurance: 'minted' });
    expect(await client.getModelSettings()).toMatchObject({ seq: 0 });
    expect(await client.getProviderQuota({ id: 'mine' })).toEqual({ status: 'unavailable' });
  });

  it('tells the other tabs and devices of a change', async () => {
    const client = kernel.as(owner());
    const caughtUp = (frame: NotificationFrame) => frame.type === 'caught_up';
    expect(await framesUntil(await client.streamNotifications({}), caughtUp)).toHaveLength(1);

    const open = new AbortController();
    const live = await client.streamNotifications({ tail: true }, { signal: open.signal });
    const told = framesUntil<NotificationFrame>(live, (frame) => frame.type === 'resource_changed');
    await change(client, 0, provider());
    const changed = {
      type: 'resource_changed',
      resource: { type: 'model-settings', id: 'model-settings' },
      resourceSeq: 1,
    };
    expect((await told).at(-1)).toMatchObject(changed);
    open.abort();
    // Also for one that connects later.
    const backlog = await framesUntil(await client.streamNotifications({}), caughtUp);
    expect(backlog[0]).toMatchObject(changed);
  });

  describe('the sandbox settings', () => {
    const body = { revision: 0, reset: true as const };

    it.each([
      ['a user', { roles: [] }],
      ['an administrator who was not verified', { roles: ['admin'], assurance: 'minted' }],
      ['an anonymous administrator', { roles: ['admin'], kind: 'anonymous' }],
    ] as [string, Partial<Principal>][])('refuse %s', async (_, rights) => {
      const client = as({ ownerId: owner(), ...rights });
      const forbidden = { status: 403, code: 'SANDBOX_SETTINGS_FORBIDDEN' };
      expect(await refusal(client.getSandboxSettings())).toEqual(forbidden);
      expect(await refusal(client.updateSandboxSettings({ body }))).toEqual(forbidden);
    });

    it('refuse the command line, which acts as an owner and not as the administrator', async () => {
      expect((await refusal(kernel.local.getSandboxSettings())).status).toBe(403);
    });

    it('are the same for every process, and never answer the key', async () => {
      const admin = as({ ownerId: owner(), roles: ['admin'] });
      const { revision } = await admin.getSandboxSettings();
      const fields = {
        enabled: true,
        provider: 'e2b-compatible',
        connectionId: 'kernel-test',
        apiUrl: 'https://api.e2b.dev',
        domain: 'e2b.app',
        template: 'code',
        desktopTemplate: '',
        lifetimeMs: 300_000,
        maxActive: 5,
        maxActivePerOwner: 1,
      } as const;
      const saved = await admin.updateSandboxSettings({ body: { revision, fields, apiKey: KEY } });
      expect(saved).toMatchObject({ source: 'settings', keySet: true, fields });
      expect(JSON.stringify([saved, await admin.getSandboxSettings()])).not.toContain(KEY);
      // Read from the database for each call, as the web server's process does.
      const { resolvedSandboxConfig } = await import('@/lib/server/sandbox/settings');
      expect((await resolvedSandboxConfig()).apiKey).toBe(KEY);
      expect(
        await refusal(admin.updateSandboxSettings({ body: { revision, reset: true } })),
      ).toMatchObject({ status: 409 });
    });
  });
});
