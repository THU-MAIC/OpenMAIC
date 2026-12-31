/**
 * What a host's `authorizeUpload` decides, through the Runtime entry and the
 * web server in front of it: a refused upload leaves nothing behind, and what
 * the host attached stays with the material, for the host alone.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/server/model-config/runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/runtime')>()),
  assertWorkspaceModelsAuthorized: async () => {},
}));

import { RuntimeApiError, type RuntimeClient } from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { claimNextOwnerMaterialExtraction } from '@/lib/persistence/owner-material-extraction';
import {
  configureGenerationRunHooks,
  type SessionTurnDecision,
  type UploadContext,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';

import { bootKernel, SERVICE_KEY, type Kernel } from './_kernel';
import { throughWebServer } from '../../helpers/web-server';

const PLAN = {
  allow: false,
  status: 429,
  code: 'PLAN_LIMIT',
  message: 'Your plan allows files of up to 10 MB',
} as const;
const ALLOW = { allow: true } as const;
const FILE = Buffer.from('%PDF-1.7 the tides of Saint-Malo');
const BODY = { name: 'Tides.pdf', bytes: FILE.byteLength };

const newOwner = () => `anon:${randomUUID()}`;
const newKey = () => `key-${randomUUID()}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code, message } = error as RuntimeApiError;
  return { status, code, message };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('authorizeUpload', () => {
  let kernel: Kernel;
  /** What the host was asked, in order. */
  let asked: UploadContext[];

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_upload_admission_test');
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    asked = [];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
  });
  afterAll(async () => {
    await kernel?.close();
  });

  function host(decide: () => SessionTurnDecision | Promise<SessionTurnDecision>) {
    resetGenerationRunHooksForTests();
    configureGenerationRunHooks({
      name: 'host',
      authorizeUpload: async (context) => {
        asked.push(context);
        return decide();
      },
    });
  }

  const register = (client: RuntimeClient, idempotencyKey = newKey(), body: object = BODY) =>
    client.registerMaterial({ idempotencyKey, body: { ...BODY, ...body } });
  async function upload(client: RuntimeClient) {
    const { id } = (await register(client)).resource;
    await client.putMaterialPart({ id, number: '1', body: new Uint8Array(FILE).buffer });
    await client.completeMaterial({ id, idempotencyKey: newKey() });
    return id;
  }
  const attributesOf = async (id: string) =>
    (await kernel.pool.query('SELECT host_attributes FROM owner_material WHERE id = $1', [id]))
      .rows[0]?.host_attributes;
  /** Every row a registration could leave behind. */
  const traces = async () =>
    (
      await kernel.pool.query(
        `SELECT (SELECT count(*)::int FROM owner_material) AS materials,
                (SELECT count(*)::int FROM runtime_commands) AS keys,
                (SELECT count(*)::int FROM asset_entries) AS assets`,
      )
    ).rows[0];

  it('is asked about the file, after the checks of the server, and given no credentials', async () => {
    host(() => ALLOW);
    const owner = newOwner();
    const client = kernel.as(owner);
    expect(await refusal(register(client, newKey(), { name: 'Tides.exe' }))).toMatchObject({
      code: 'UNSUPPORTED_TYPE',
    });
    expect(asked).toEqual([]);
    await register(client);
    expect(asked).toEqual([
      {
        principal: expect.objectContaining({ ownerId: owner }),
        ownerId: owner,
        name: 'Tides.pdf',
        mimeType: 'application/pdf',
        bytes: FILE.byteLength,
        headers: expect.any(Headers),
      },
    ]);
    const headers = JSON.stringify([...asked[0]!.headers]);
    expect(headers).not.toContain(SERVICE_KEY);
    expect(headers).not.toMatch(/authorization|x-openmaic-principal|cookie/);
  });

  it('leaves nothing of a refused upload, and its key free', async () => {
    const client = kernel.as(newOwner());
    const key = newKey();
    const before = await traces();
    host(() => PLAN);
    const { allow: _, ...told } = PLAN;
    expect(await refusal(register(client, key))).toEqual(told);
    for (const broken of [
      () => {
        throw new Error('the plan service is down');
      },
      () => ({}) as never,
    ]) {
      host(broken);
      const answer = await refusal(register(client, key));
      expect(answer).toMatchObject({ status: 500, code: 'UPLOAD_CHECK_FAILED' });
      expect(answer.message).not.toContain('plan service');
    }
    expect(await traces()).toEqual(before);

    host(() => ALLOW);
    expect((await register(client, key)).duplicate).toBe(false);
  });

  it('gives up on a host that does not answer', async () => {
    host(() => new Promise(() => {}));
    const before = await traces();
    expect(await refusal(register(kernel.as(newOwner())))).toMatchObject({
      status: 500,
      code: 'UPLOAD_CHECK_FAILED',
    });
    expect(await traces()).toEqual(before);
  }, 15_000);

  it('asks once for a repeated command, whatever it would say by then', async () => {
    const client = kernel.as(newOwner());
    const key = newKey();
    host(() => ALLOW);
    const first = await register(client, key);
    host(() => PLAN);
    expect(await register(client, key)).toEqual({ ...first, duplicate: true });
    expect(await refusal(register(client, key, { name: 'Other.pdf' }))).toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(asked).toHaveLength(1);
  });

  it('keeps the attributes for the host, through a claim of the owner and to every try', async () => {
    host(() => ({ allow: true, attributes: { plan: 'full' } }));
    const visitor = newOwner();
    const client = kernel.as(visitor);
    const id = await upload(client);
    expect(await attributesOf(id)).toEqual({ plan: 'full' });
    const seen = JSON.stringify([
      await client.getMaterialSnapshot({ id }),
      await client.listMaterials(),
    ]);
    expect(seen).not.toMatch(/attributes|"plan"/i);

    const account = `user:${randomUUID()}`;
    await claimOwner(visitor, account, { toKind: 'user' });
    // Whoever takes the extraction reads them from the row: a first worker that is gone, and the next.
    for (const [claims, now] of [
      [1, Date.now()],
      [2, Date.now() + 60 * 60_000],
    ] as const) {
      const claim = await claimNextOwnerMaterialExtraction(kernel.pool as never, {
        leaseTtlMs: 60_000,
        now,
        createToken: randomUUID,
      });
      expect(claim).toMatchObject({
        materialId: id,
        ownerId: account,
        attributes: { plan: 'full' },
        claims,
      });
    }
  });

  it('hears what the browser sent through the web server, whose answer is the refusal', async () => {
    host(() => ({ ...PLAN, headers: { 'retry-after': '60' } }));
    const answer = await throughWebServer(
      new Request('http://localhost/api/v1/materials', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': newKey(),
          cookie: `anonymous_id=${randomUUID()}`,
          authorization: 'Bearer from-the-browser',
          'x-client-channel': 'desktop',
        },
        body: JSON.stringify(BODY),
      }),
    );
    expect(answer.status).toBe(429);
    expect(answer.headers.get('retry-after')).toBe('60');
    expect(await answer.json()).toEqual({ error: { code: PLAN.code, message: PLAN.message } });
    const { headers } = asked[0]!;
    expect(headers.get('x-client-channel')).toBe('desktop');
    expect(headers.has('cookie') || headers.has('authorization')).toBe(false);
  });

  it('stores none for an upload the host attached nothing to', async () => {
    host(() => ALLOW);
    const { id } = (await register(kernel.as(newOwner()))).resource;
    expect(await attributesOf(id)).toBeNull();
  });
});
