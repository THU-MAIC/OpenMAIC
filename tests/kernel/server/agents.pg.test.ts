/**
 * The `agents` resource, `usage` and `generation-options` over the Runtime's
 * HTTP entry on PostgreSQL: built-in agents refuse every change, the others are
 * their owner's alone, and a key applies its command once.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { Value } from 'typebox/value';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentList, GenerationOptions, Usage } from '@/runtime/contract';
import {
  createRuntimeClient,
  RuntimeApiError,
  type NotificationFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { customAgentSchema, MAX_CUSTOM_AGENTS } from '@/lib/orchestration/registry/schema';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { importOwnerAgents } from '@/lib/server/agents/store';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';

import { bootKernel, framesUntil, SERVICE_KEY, servicePrincipal, type Kernel } from './_kernel';

const RETIRED = { status: 403, code: 'OWNER_RETIRED' };
const MISSING = { status: 404, code: 'AGENT_NOT_FOUND' };
const READ_ONLY = { status: 403, code: 'BUILT_IN_AGENT_READ_ONLY' };

let serial = 0;
/** An owner no other test uses. */
const owner = () => `teacher-${(serial += 1)}`;
const visitor = () => `anon:${randomUUID()}`;
const newKey = () => `key-${(serial += 1)}`;

const fields = (name = 'Tutor') => ({
  name,
  role: 'student',
  persona: 'Asks good questions.',
  avatar: '/avatars/curious.png',
  color: '#ec4899',
  allowedActions: ['wb_open'],
  priority: 5,
});

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('agents over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_agents_test');
  }, 60_000);
  afterEach(() => {
    vi.unstubAllEnvs();
    setDeploymentConfigForTests();
    setWorkspaceLayerLoaderForTests();
  });
  afterAll(() => kernel?.close());

  const create = (client: RuntimeClient, id: string, name?: string, idempotencyKey = newKey()) =>
    client.createAgent({ idempotencyKey, body: { id, ...fields(name) } });
  const update = (client: RuntimeClient, id: string, name?: string, idempotencyKey = newKey()) =>
    client.updateAgent({ id, idempotencyKey, body: fields(name) });
  const remove = (client: RuntimeClient, id: string, idempotencyKey = newKey()) =>
    client.deleteAgent({ id, idempotencyKey });
  const own = async (client: RuntimeClient) =>
    (await client.listAgents()).agents.filter(({ isDefault }) => !isDefault);
  const names = async (client: RuntimeClient) =>
    (await own(client)).map(({ id, name }) => [id, name]);
  const importFor = async (ownerId: string, ids: readonly string[]) =>
    importOwnerAgents(
      (await getServerPersistenceProvider(process.env.DATABASE_URL!)).pool,
      ownerId,
      ids.map((id) => ({ id, ...fields() })),
    );
  /** What the owner's notifications say of its agents after `afterSeq`, and where they end. */
  async function announced(client: RuntimeClient, afterSeq?: number) {
    const frames = await framesUntil<NotificationFrame>(
      await client.streamNotifications({ afterSeq }),
      (frame) => frame.type === 'caught_up',
    );
    return {
      cursor: (frames.at(-1) as { seq: number }).seq,
      agents: frames
        .flatMap((frame) =>
          frame.type === 'resource_changed' && frame.resource.type === 'agent'
            ? [[frame.resource.id, frame.resourceSeq]]
            : [],
        )
        .sort(),
    };
  }

  it('lists them among its features, the built-in ones first', async () => {
    expect((await kernel.local.getCapabilities()).features).toEqual(
      expect.arrayContaining(['agents', 'usage']),
    );
    const client = kernel.as(owner());
    await create(client, 'tutor');
    const list = await client.listAgents();
    expect(Value.Check(AgentList, list)).toBe(true);
    expect(list.agents.map(({ id, isDefault }) => [id, isDefault])).toEqual([
      ...[1, 2, 3, 4, 5, 6].map((n) => [`default-${n}`, true]),
      ['tutor', false],
    ]);
    expect(list.agents.at(-1)).toMatchObject(fields());
  });

  it('creates, replaces and deletes an agent, each once per key', async () => {
    const client = kernel.as(owner());
    const created = await create(client, 'tutor', 'Tutor', 'create');
    expect(created).toEqual({
      idempotencyKey: 'create',
      duplicate: false,
      resource: { type: 'agent', id: 'tutor' },
      seq: 1,
    });
    expect(await create(client, 'tutor', 'Tutor', 'create')).toEqual({
      ...created,
      duplicate: true,
    });
    const reused = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
    expect(await refusal(create(client, 'tutor', 'Another', 'create'))).toEqual(reused);
    expect(await refusal(create(client, 'tutor'))).toEqual({ status: 409, code: 'AGENT_EXISTS' });

    // A field that is left out is removed.
    const voiceDesign = { identity: 'a', texture: 'b', delivery: 'c' };
    const voiced = { ...fields('Voiced'), voiceDesign };
    await client.updateAgent({ id: 'tutor', idempotencyKey: newKey(), body: voiced });
    expect((await own(client))[0]).toMatchObject({ name: 'Voiced', voiceDesign });
    expect(await update(client, 'tutor', 'Renamed', 'update')).toMatchObject({ seq: 3 });
    expect(await update(client, 'tutor', 'Renamed', 'update')).toMatchObject({ duplicate: true });
    expect((await own(client))[0]).not.toHaveProperty('voiceDesign');

    expect(await remove(client, 'tutor', 'delete')).toMatchObject({ duplicate: false, seq: 4 });
    expect(await remove(client, 'tutor', 'delete')).toMatchObject({ duplicate: true, seq: 4 });
    expect(await own(client)).toEqual([]);
    // A refused command leaves its key to the next one.
    expect(await refusal(remove(client, 'tutor', 'again'))).toEqual(MISSING);
    expect(await refusal(update(client, 'tutor', 'Late', 'again'))).toEqual(MISSING);
    expect(await create(client, 'tutor', 'Back', 'again')).toMatchObject({ seq: 5 });
  });

  it('refuses to change, delete or shadow a built-in agent', async () => {
    const client = kernel.as(owner());
    expect(await refusal(update(client, 'default-1'))).toEqual(READ_ONLY);
    expect(await refusal(remove(client, 'default-1'))).toEqual(READ_ONLY);
    expect(await refusal(create(client, 'default-1'))).toEqual(READ_ONLY);
    expect(await refusal(create(client, 'default-99'))).toEqual(READ_ONLY);
  });

  it('checks what an agent may be', async () => {
    const client = kernel.as(owner());
    const agent = { id: 'tutor', ...fields() };
    for (const body of [
      {},
      { ...agent, name: '' },
      { ...agent, priority: 'high' },
      { ...agent, priority: 1_000 },
      { ...agent, isGenerated: true },
      { ...agent, id: 'has space' },
      { ...agent, voiceConfig: { providerId: 'x' } },
    ]) {
      const sent = client.createAgent({ idempotencyKey: newKey(), body: body as typeof agent });
      expect(await refusal(sent), JSON.stringify(body)).toEqual({
        status: 400,
        code: 'INVALID_REQUEST',
      });
    }
    const huge = { ...agent, persona: 'x'.repeat(300 * 1024) };
    expect(
      (await refusal(client.createAgent({ idempotencyKey: newKey(), body: huge }))).status,
    ).toBe(413);
  });

  it('takes the largest agent the registry allows', async () => {
    const client = kernel.as(owner());
    // Every string at its limit, in characters JSON escapes to six bytes.
    const text = (length: number) => '\u0001'.repeat(length);
    const worst = {
      id: 'w'.repeat(128),
      ...{ name: text(200), role: text(64), persona: text(32_000) },
      ...{ avatar: text(2_048), color: text(64), priority: 100 },
      allowedActions: Array.from({ length: 64 }, () => text(64)),
      voiceConfig: { providerId: text(64), modelId: text(128), voiceId: text(256) },
      voiceDesign: { identity: text(500), texture: text(500), delivery: text(500) },
    };
    expect(customAgentSchema.safeParse(worst).success).toBe(true);
    await client.createAgent({ idempotencyKey: newKey(), body: worst });
    const cjk = { id: 'cjk', ...fields(), persona: '课'.repeat(32_000) };
    await client.createAgent({ idempotencyKey: newKey(), body: cjk });
    expect((await own(client)).at(-1)!.persona).toHaveLength(32_000);
  });

  it('keeps each owner to its own agents', async () => {
    const [alice, bob] = [kernel.as(owner()), kernel.as(owner())];
    await create(alice, 'tutor', 'Alice’s');
    expect(await own(bob)).toEqual([]);
    expect(await refusal(update(bob, 'tutor'))).toEqual(MISSING);
    expect(await refusal(remove(bob, 'tutor'))).toEqual(MISSING);
    // Bob may use the same id for an agent of his own.
    await create(bob, 'tutor', 'Bob’s');
    expect(await names(alice)).toEqual([['tutor', 'Alice’s']]);
  });

  it('holds an id and the limit when creates race', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const seeds = Array.from({ length: MAX_CUSTOM_AGENTS - 3 }, (_, index) => `seed-${index}`);
    await importFor(ownerId, seeds);
    const same = await Promise.allSettled([1, 2, 3].map(() => create(client, 'one')));
    expect(same.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const race = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) => create(client, `race-${index}`)),
    );
    expect(race.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
    for (const result of race) {
      if (result.status === 'fulfilled') continue;
      expect(result.reason).toMatchObject({ status: 409, code: 'AGENT_LIMIT_REACHED' });
    }
    expect(await own(client)).toHaveLength(MAX_CUSTOM_AGENTS);
  });

  it('treats ids that name Object.prototype members as ordinary ids', async () => {
    const client = kernel.as(owner());
    const ids = ['__proto__', 'constructor', 'toString'];
    for (const id of ids) await create(client, id);
    expect((await own(client)).map(({ id }) => id).sort()).toEqual(ids);
  });

  it('announces what a command and the import change', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const { cursor } = await announced(client);
    await create(client, 'tutor');
    await update(client, 'tutor');
    await importFor(ownerId, ['tutor', 'buddy']);
    const after = await announced(client, cursor);
    // The import left the agent that was there as it is.
    expect(after.agents).toEqual([
      ['buddy', 1],
      ['tutor', 2],
    ]);
    await remove(client, 'tutor');
    expect((await announced(client, after.cursor)).agents).toEqual([['tutor', 3]]);
  });

  it('moves with a claim, after which the old identity is refused', async () => {
    const [from, to] = [visitor(), owner()];
    const [old, account] = [kernel.as(from), kernel.as(to)];
    await create(old, 'mine', 'Mine');
    await update(old, 'mine', 'Mine');
    await create(old, 'both', 'Old');
    await create(account, 'both', 'Account’s');
    const { cursor } = await announced(account);
    await claimOwner(from, to);

    for (const call of [
      () => old.listAgents(),
      () => create(old, 'late'),
      () => update(old, 'mine'),
      () => remove(old, 'mine'),
      () => old.getUsage(),
      () => old.getGenerationOptions(),
    ]) {
      expect(await refusal(call())).toEqual(RETIRED);
    }
    expect((await names(account)).sort()).toEqual([
      ['both', 'Account’s'],
      ['mine', 'Mine'],
    ]);
    expect((await announced(account, cursor)).agents).toEqual([['mine', 3]]);
  });

  it('adds up the usage log, of all months or of some', async () => {
    const client = kernel.as(owner());
    const record = (createdAt: number) => ({
      ...{ id: randomUUID(), createdAt, kind: 'llm', source: 'chat', unit: 'token' },
      ...{ providerId: 'openai', modelId: 'gpt-x', modelString: 'openai:gpt-x' },
      ...{ inputTokens: 100, outputTokens: 20, reasoningTokens: 0 },
      ...{ cacheReadTokens: 30, cacheCreationTokens: 10 },
    });
    const files: Record<string, string> = {
      '2026-05.jsonl': JSON.stringify(record(Date.UTC(2026, 4, 1))),
      '2026-06.jsonl': JSON.stringify(record(Date.UTC(2026, 5, 29))),
    };
    const isUsage = (path: unknown) => /[\\/]usage$/.test(String(path));
    const name = (path: unknown) => String(path).split(/[\\/]/).at(-1)!;
    const { readdir, readFile } = fs.promises;
    const spies = [
      vi
        .spyOn(fs.promises, 'readdir')
        .mockImplementation(((path: string, ...rest: never[]) =>
          isUsage(path) ? Promise.resolve(Object.keys(files)) : readdir(path, ...rest)) as never),
      vi
        .spyOn(fs.promises, 'readFile')
        .mockImplementation(((path: string, ...rest: never[]) =>
          Object.hasOwn(files, name(path))
            ? Promise.resolve(files[name(path)])
            : readFile(path, ...rest)) as never),
    ];
    try {
      const usage = await client.getUsage();
      expect(Value.Check(Usage, usage)).toBe(true);
      expect(usage.totals).toEqual({ requests: 2, llmTokens: 240 });
      expect(usage.byDay.map(({ key }) => key)).toEqual(['2026-05-01', '2026-06-29']);
      expect((await client.getUsage({ months: '2026-06' })).totals.requests).toBe(1);
      expect((await refusal(client.getUsage({ months: 'June' }))).status).toBe(400);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('reads the generation options from the owner’s settings, and from none for a new one', async () => {
    const providers = { tv: { preset: 'tavily', apiKey: 'k' } };
    setDeploymentConfigForTests({
      layer: { source: 'deployment', config: { providers, slots: { webSearch: 'tv' } } } as never,
      legacy: false,
      notices: [],
    });
    const asked: string[] = [];
    setWorkspaceLayerLoaderForTests(async (ownerId) => {
      asked.push(ownerId);
      return null;
    });
    const ownerId = owner();
    const options = await kernel.as(ownerId).getGenerationOptions();
    expect(Value.Check(GenerationOptions, options)).toBe(true);
    expect(options.capabilities.webSearch).toBe(true);
    expect(options.materials.formats).toContainEqual({
      id: 'pdf',
      mime: 'application/pdf',
      extensions: ['.pdf'],
    });
    expect(new Set(asked)).toEqual(new Set([ownerId]));

    asked.length = 0;
    const minted = createRuntimeClient({
      baseUrl: kernel.connection.url,
      token: SERVICE_KEY,
      principal: { ...servicePrincipal(visitor()), assurance: 'minted' },
    });
    expect(await minted.getGenerationOptions()).toEqual(options);
    expect(asked).toEqual([]);
  });
});
