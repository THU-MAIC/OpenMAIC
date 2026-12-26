/**
 * The `profile` and `preferences` resources over the Runtime's HTTP entry on
 * PostgreSQL: who has them, that a key applies its change once, what a claim
 * keeps, and what a generation takes from the profile.
 */
import { Value } from 'typebox/value';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Preferences, Profile } from '@/runtime/contract';
import {
  createRuntimeClient,
  RuntimeApiError,
  type NotificationFrame,
  type Principal,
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

const EMPTY = { seq: 0, nickname: '', avatar: '', bio: '' };
const CONFLICT = { status: 409, code: 'CONFLICT' };

let serial = 0;
const owner = () => `person-${(serial += 1)}`;
const visitor = () => `anon:${crypto.randomUUID()}`;
const newKey = () => `key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('profile and preferences over the Runtime', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_profile_test');
    setDeploymentConfigForTests(MODEL_CONFIG);
  });
  afterAll(async () => {
    setDeploymentConfigForTests();
    await kernel?.close();
  });

  const recorded = async (ownerId: string) =>
    (
      await kernel.pool.query(
        `SELECT resource_type, idempotency_key, request_hash FROM runtime_commands
          WHERE owner_id = $1 ORDER BY created_at`,
        [ownerId],
      )
    ).rows;

  it('lists both resources among its features', async () => {
    const { features } = await kernel.local.getCapabilities();
    expect(features).toEqual(expect.arrayContaining(['profile', 'preferences']));
  });

  it('keeps what a change of the profile leaves out', async () => {
    const client = kernel.as(owner());
    expect(await client.getProfile()).toEqual(EMPTY);
    const receipt = await client.updateProfile({
      idempotencyKey: 'first',
      body: { expectedSeq: 0, nickname: 'Ada', bio: 'Grade 8' },
    });
    expect(receipt).toEqual({
      idempotencyKey: 'first',
      duplicate: false,
      resource: { type: 'profile', id: 'profile' },
      seq: 1,
    });
    await client.updateProfile({ idempotencyKey: newKey(), body: { expectedSeq: 1, bio: '' } });
    const profile = await client.getProfile();
    expect(Value.Check(Profile, profile)).toBe(true);
    expect(profile).toEqual({ ...EMPTY, seq: 2, nickname: 'Ada' });
    // The other resource has not changed.
    expect(await client.getPreferences()).toEqual({ seq: 0 });
  });

  it('refuses a profile changed since it was read, and gives the key back', async () => {
    const client = kernel.as(owner());
    const update = (idempotencyKey: string, expectedSeq: number, nickname: string) =>
      client.updateProfile({ idempotencyKey, body: { expectedSeq, nickname } });
    expect(await refusal(update('early', 1, 'Ada'))).toEqual(CONFLICT);
    expect(await client.getProfile()).toEqual(EMPTY);
    await update('a', 0, 'Ada');
    expect(await refusal(update('b', 0, 'Grace'))).toEqual(CONFLICT);
    expect((await client.getProfile()).nickname).toBe('Ada');
    expect((await update('b', 1, 'Grace')).seq).toBe(2);
  });

  it('lets one of two first saves through', async () => {
    const client = kernel.as(owner());
    const saves = await Promise.allSettled(
      ['Ada', 'Grace'].map((nickname) =>
        client.updateProfile({ idempotencyKey: newKey(), body: { expectedSeq: 0, nickname } }),
      ),
    );
    expect(saves.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await client.getProfile()).seq).toBe(1);
  });

  it('applies the last change of a preference, a list as a whole', async () => {
    const client = kernel.as(owner());
    const voice = { providerId: 'openai-tts', voiceId: 'nova' };
    await client.updatePreferences({
      idempotencyKey: newKey(),
      body: { expectedSeq: 0, voice, speechSpeed: 1.5, agentMode: 'preset', agentIds: ['a', 'b'] },
    });
    const { seq } = await client.updatePreferences({
      idempotencyKey: newKey(),
      body: { agentIds: ['c'], agentVoices: [{ agentId: 'c', ...voice }] },
    });
    const preferences = await client.getPreferences();
    expect(Value.Check(Preferences, preferences)).toBe(true);
    expect(preferences).toEqual({
      seq,
      voice,
      speechSpeed: 1.5,
      agentMode: 'preset',
      agentIds: ['c'],
      agentVoices: [{ agentId: 'c', ...voice }],
    });
    const late = { idempotencyKey: newKey(), body: { expectedSeq: 1, speechSpeed: 1 } };
    expect(await refusal(client.updatePreferences(late))).toEqual(CONFLICT);
  });

  it('removes the voice with null, and nothing else', async () => {
    const client = kernel.as(owner());
    const voice = { providerId: 'openai-tts', voiceId: 'nova' };
    await client.updatePreferences({
      idempotencyKey: newKey(),
      body: { voice, speechSpeed: 1.5, agentVoices: [{ agentId: 'a', ...voice }] },
    });
    const removal = { idempotencyKey: newKey(), body: { voice: null, autoPlayLecture: true } };
    expect((await client.updatePreferences(removal)).seq).toBe(2);
    const left = {
      speechSpeed: 1.5,
      autoPlayLecture: true,
      agentVoices: [{ agentId: 'a', ...voice }],
    };
    expect(await client.getPreferences()).toEqual({ seq: 2, ...left });

    // A key that is repeated does not remove a voice chosen since.
    await client.updatePreferences({ idempotencyKey: newKey(), body: { voice } });
    expect(await client.updatePreferences(removal)).toMatchObject({ duplicate: true, seq: 2 });
    expect(await client.getPreferences()).toEqual({ seq: 3, voice, ...left });

    const none = { idempotencyKey: newKey(), body: { speechSpeed: null } };
    expect(await refusal(client.updatePreferences(none as never))).toEqual({
      status: 400,
      code: 'INVALID_REQUEST',
    });
  });

  it('applies a repeated key once, and keeps nothing of the request but its hash', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const body = { expectedSeq: 0, nickname: 'Ada' };
    const first = await client.updateProfile({ idempotencyKey: 'k', body });
    await client.updateProfile({
      idempotencyKey: newKey(),
      body: { expectedSeq: 1, nickname: 'B' },
    });
    expect(await client.updateProfile({ idempotencyKey: 'k', body })).toEqual({
      ...first,
      duplicate: true,
    });
    expect((await client.getProfile()).nickname).toBe('B');
    const other = { idempotencyKey: 'k', body: { expectedSeq: 0, nickname: 'C' } };
    expect(await refusal(client.updateProfile(other))).toEqual({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(JSON.stringify(await recorded(ownerId))).not.toContain('Ada');
  });

  it('refuses text that cannot be stored', async () => {
    const body = { expectedSeq: 0, bio: 'a\u0000b' };
    expect(
      await refusal(kernel.as(owner()).updateProfile({ idempotencyKey: newKey(), body })),
    ).toEqual({ status: 400, code: 'INVALID_REQUEST' });
  });

  it('shows an owner its own only', async () => {
    const [one, two] = [kernel.as(owner()), kernel.as(owner())];
    await one.updateProfile({
      idempotencyKey: newKey(),
      body: { expectedSeq: 0, nickname: 'Ada' },
    });
    await one.updatePreferences({ idempotencyKey: newKey(), body: { speechSpeed: 2 } });
    expect(await two.getProfile()).toEqual(EMPTY);
    expect(await two.getPreferences()).toEqual({ seq: 0 });
  });

  it.each([
    ['shared', { kind: 'shared' }],
    ['created by the request', { kind: 'anonymous', assurance: 'minted' }],
  ] as const)('has none of an owner that is %s', async (_, principal) => {
    const client = createRuntimeClient({
      baseUrl: kernel.connection.url,
      token: SERVICE_KEY,
      principal: { ...servicePrincipal(visitor()), ...principal } as Principal,
    });
    const body = { expectedSeq: 0 };
    for (const call of [
      () => client.getProfile(),
      () => client.getPreferences(),
      () => client.updateProfile({ idempotencyKey: newKey(), body }),
      () => client.updatePreferences({ idempotencyKey: newKey(), body }),
    ]) {
      expect(await refusal(call())).toEqual({ status: 404, code: 'NOT_FOUND' });
    }
  });

  it('moves with a claim what the account has none of, and refuses the retired owner', async () => {
    const [from, to] = [visitor(), owner()];
    const [anonymous, account] = [kernel.as(from), kernel.as(to)];
    await account.updateProfile({
      idempotencyKey: newKey(),
      body: { expectedSeq: 0, nickname: 'Account' },
    });
    await anonymous.updateProfile({
      idempotencyKey: newKey(),
      body: { expectedSeq: 0, nickname: 'Visitor', bio: 'Hi' },
    });
    await anonymous.updatePreferences({ idempotencyKey: newKey(), body: { speechSpeed: 1.5 } });
    const caughtUp = async (afterSeq?: number) =>
      framesUntil<NotificationFrame>(
        await account.streamNotifications({ afterSeq }),
        ({ type }) => type === 'caught_up',
      );
    const cursor = (await caughtUp()).at(-1)! as { seq: number };
    await claimOwner(from, to);

    expect(await account.getProfile()).toEqual({ ...EMPTY, seq: 1, nickname: 'Account' });
    expect(await account.getPreferences()).toEqual({ seq: 1, speechSpeed: 1.5 });
    expect((await caughtUp(cursor.seq)).slice(0, -1)).toEqual([
      expect.objectContaining({
        resource: { type: 'preferences', id: 'preferences' },
        resourceSeq: 1,
      }),
    ]);
    const retired = { status: 403, code: 'OWNER_RETIRED' };
    const body = { expectedSeq: 1, nickname: 'Late' };
    expect(await refusal(anonymous.getProfile())).toEqual(retired);
    expect(await refusal(anonymous.getPreferences())).toEqual(retired);
    expect(await refusal(anonymous.updateProfile({ idempotencyKey: newKey(), body }))).toEqual(
      retired,
    );
  });

  it('names each in the notifications when it changes', async () => {
    const client = kernel.as(owner());
    const until = async (count: number, afterSeq: number) => {
      const seen: unknown[] = [];
      await framesUntil<NotificationFrame>(
        await client.streamNotifications({ afterSeq }),
        (frame) => {
          if (frame.type === 'resource_changed') seen.push([frame.resource, frame.resourceSeq]);
          return seen.length === count || (count === 0 && frame.type === 'caught_up');
        },
      );
      return seen;
    };
    await until(0, 0);
    const profile = { expectedSeq: 0, nickname: 'Ada' };
    await client.updateProfile({ idempotencyKey: newKey(), body: profile });
    await client.updatePreferences({ idempotencyKey: newKey(), body: { speechSpeed: 2 } });
    await client.updatePreferences({ idempotencyKey: newKey(), body: { speechSpeed: 1 } });
    // They share a row, and with it the time by which changes are ordered.
    expect(await until(2, 0)).toEqual(
      expect.arrayContaining([
        [{ type: 'profile', id: 'profile' }, 1],
        [{ type: 'preferences', id: 'preferences' }, 2],
      ]),
    );
  });

  describe('a generation', () => {
    const learner = async (
      client: ReturnType<Kernel['as']>,
      idempotencyKey: string,
      extra = {},
    ) => {
      const body = { requirement: 'Teach photosynthesis', ...extra };
      const { resource } = await client.startGeneration({ idempotencyKey, body });
      const { input } = await client.getGenerationSnapshot({ id: resource.id });
      await client.cancelGeneration({ id: resource.id, idempotencyKey: newKey() });
      return { id: resource.id, learnerProfile: input.learnerProfile };
    };

    it('takes the stored profile when it carries none', async () => {
      const client = kernel.as(owner());
      expect((await learner(client, newKey())).learnerProfile).toBeUndefined();
      const body = { expectedSeq: 0, nickname: ' Ada ', bio: 'Grade 8', avatar: '/a.png' };
      await client.updateProfile({ idempotencyKey: newKey(), body });
      const first = await learner(client, 'start');
      expect(first.learnerProfile).toEqual({ nickname: 'Ada', bio: 'Grade 8' });

      // The key still answers its generation once the profile is another one.
      await client.updateProfile({ idempotencyKey: newKey(), body: { expectedSeq: 1, bio: '' } });
      const repeated = await client.startGeneration({
        idempotencyKey: 'start',
        body: { requirement: 'Teach photosynthesis' },
      });
      expect(repeated).toMatchObject({ duplicate: true, resource: { id: first.id } });
    });

    it('keeps what it carries, also when that is nothing', async () => {
      const client = kernel.as(owner());
      const body = { expectedSeq: 0, nickname: 'Ada', bio: 'Grade 8' };
      await client.updateProfile({ idempotencyKey: newKey(), body });
      const carried = { learnerProfile: { nickname: 'Sam' } };
      expect((await learner(client, newKey(), carried)).learnerProfile).toEqual({
        nickname: 'Sam',
      });
      expect((await learner(client, newKey(), { learnerProfile: {} })).learnerProfile).toEqual({});
    });
  });
});
