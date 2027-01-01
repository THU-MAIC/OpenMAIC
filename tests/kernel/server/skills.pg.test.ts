/**
 * The `skills` resource over the Runtime's HTTP entry on PostgreSQL: that a key
 * applies its command once, that a name and the limit hold for requests at
 * once, whose skills answer, and that a change of the agent itself is
 * announced like one of a page.
 */
import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { Value } from 'typebox/value';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SkillList } from '@/runtime/contract';
import {
  readFrames,
  RuntimeApiError,
  type NotificationFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { createUserSkill, patchUserSkill } from '@/lib/server/agent-runtime/user-skills';
import { buildUserSkillZip } from '@/lib/server/skill-export';

import { bootKernel, framesUntil, SERVICE_KEY, type Kernel } from './_kernel';

const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };
const RETIRED = { status: 403, code: 'OWNER_RETIRED' };
const LIMIT = 50;

let serial = 0;
/** An owner no other test uses. */
const owner = () => `skilled-${(serial += 1)}`;
const visitor = () => `anon:${randomUUID()}`;
const newKey = () => `key-${(serial += 1)}`;
const base64 = (bytes: string | Uint8Array) => Buffer.from(bytes as string).toString('base64');

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

const markdown = (name: string, text = 'Instructions') =>
  `---\nname: ${name}\ntitle: ${name}\ndescription: What it is for\n---\n\n${text}`;
const input = (name: string, content = 'Instructions') => ({
  name,
  title: name,
  description: 'What it is for',
  content,
});

describe.skipIf(!process.env.PG_CONTRACT_URL)('skills over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_skills_test');
  }, 60_000);
  beforeEach(() => vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => kernel?.close());

  const add = (client: RuntimeClient, name: string, text?: string, idempotencyKey = newKey()) =>
    client.addSkill({
      idempotencyKey,
      body: { fileName: 'SKILL.md', content: base64(markdown(name, text)) },
    });
  const own = async (client: RuntimeClient) =>
    (await client.listSkills()).skills.filter(({ source }) => source === 'user');
  const recorded = async (ownerId: string) =>
    (
      await kernel.pool.query(
        `SELECT action, idempotency_key FROM runtime_commands
          WHERE owner_id = $1 AND resource_type = 'skill' ORDER BY created_at`,
        [ownerId],
      )
    ).rows;
  /** What the owner's notifications say of its skills after `afterSeq`, and where they end. */
  async function announced(client: RuntimeClient, afterSeq?: number) {
    const frames = await framesUntil<NotificationFrame>(
      await client.streamNotifications({ afterSeq }),
      (frame) => frame.type === 'caught_up',
    );
    return {
      cursor: (frames.at(-1) as { seq: number }).seq,
      skills: frames.flatMap((frame) =>
        frame.type === 'resource_changed' && frame.resource.type === 'skill'
          ? [[frame.resource.id, frame.resourceSeq]]
          : [],
      ),
    };
  }

  it('is a feature, and served, only where the agent is enabled', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('skills');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', '');
    expect((await kernel.local.getCapabilities()).features).not.toContain('skills');
    const refused = { status: 501, code: 'NOT_IMPLEMENTED' };
    const client = kernel.as(owner());
    expect(await refusal(client.listSkills())).toEqual(refused);
    expect(await refusal(add(client, 'my-notes'))).toEqual(refused);
    expect(await refusal(client.getSkill({ id: 'usk_1' }))).toEqual(refused);
    expect(await refusal(client.downloadSkill({ id: 'openmaic' }))).toEqual(refused);
    const command = { id: 'usk_1', idempotencyKey: newKey() };
    expect(await refusal(client.deleteSkill(command))).toEqual(refused);
  });

  it('lists the built-in skills, then the owner’s own', async () => {
    const client = kernel.as(owner());
    const before = await client.listSkills();
    expect(Value.Check(SkillList, before)).toBe(true);
    expect(before.skills.length).toBeGreaterThan(0);
    expect(before.skills.every(({ source }) => source === 'builtin')).toBe(true);

    const receipt = await add(client, 'my-notes', 'Take notes.\n\nAll of them.');
    const { id } = receipt.resource;
    expect(receipt).toMatchObject({ duplicate: false, resource: { type: 'skill' }, seq: 1 });
    expect((await client.listSkills()).skills.at(-1)).toEqual({
      id,
      name: 'my-notes',
      title: 'my-notes',
      description: 'What it is for',
      hasConstraints: false,
      source: 'user',
    });
    expect(await client.getSkill({ id })).toEqual({ id, content: 'Take notes.\n\nAll of them.' });
  });

  it('takes the zip it gives out, and its receipt is the first one’s for a repeated key', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const zip = await buildUserSkillZip(input('my-packed', 'Packed'));
    const command = {
      idempotencyKey: 'add',
      body: { fileName: 'my-packed-skill.ZIP', content: base64(zip) },
    };
    const first = await client.addSkill(command);
    expect(await client.addSkill(command)).toEqual({ ...first, duplicate: true });
    expect(await refusal(add(client, 'my-other', undefined, 'add'))).toEqual({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await own(client)).toHaveLength(1);

    const { id } = first.resource;
    const download = await client.downloadSkill({ id });
    expect(download.headers.get('content-type')).toBe('application/zip');
    expect(download.headers.get('content-disposition')).toBe(
      `attachment; filename="${id}-skill.zip"`,
    );
    const packed = await JSZip.loadAsync(await download.arrayBuffer());
    expect(await packed.file('my-packed/SKILL.md')!.async('string')).toContain('Packed');

    const remove = { id, idempotencyKey: 'delete' };
    expect(await client.deleteSkill(remove)).toMatchObject({ duplicate: false, seq: 2 });
    expect(await client.deleteSkill(remove)).toMatchObject({ duplicate: true, seq: 2 });
    expect(await own(client)).toEqual([]);
    expect(await recorded(ownerId)).toEqual([
      { action: 'add', idempotency_key: 'add' },
      { action: 'delete', idempotency_key: 'delete' },
    ]);
  });

  it('keeps nothing of the skill but a hash in the record of its key', async () => {
    const ownerId = owner();
    await add(kernel.as(ownerId), 'my-secret', 'Very private');
    const { rows } = await kernel.pool.query('SELECT * FROM runtime_commands WHERE owner_id = $1', [
      ownerId,
    ]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/private|my-secret/i);
  });

  it('downloads the skills everyone has, and no others', async () => {
    const client = kernel.as(owner());
    const builtin = (await client.listSkills()).skills[0]!;
    for (const id of ['openmaic', builtin.id]) {
      const zip = await JSZip.loadAsync(await (await client.downloadSkill({ id })).arrayBuffer());
      expect(zip.file(`${id}/SKILL.md`)).not.toBeNull();
    }
    expect(await refusal(client.downloadSkill({ id: 'no-such' }))).toEqual(NOT_FOUND);
    expect(await refusal(client.downloadSkill({ id: '_private' }))).toEqual(NOT_FOUND);
    expect(await refusal(client.getSkill({ id: builtin.id }))).toEqual(NOT_FOUND);
  });

  it('refuses what is not a skill, and gives the key back', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const invalid = { status: 400, code: 'SKILL_INVALID' };
    const send = (fileName: string, content: string) =>
      refusal(client.addSkill({ idempotencyKey: 'add', body: { fileName, content } }));

    expect(await send('SKILL.md', base64('No front matter'))).toEqual(invalid);
    const invalidName = { status: 400, code: 'SKILL_NAME_INVALID' };
    expect(await send('SKILL.md', base64(markdown('builtin')))).toEqual(invalidName);
    const zip = new JSZip().file('SKILL.md', markdown('my--notes'));
    expect(
      await send('notes.zip', base64(await zip.generateAsync({ type: 'uint8array' }))),
    ).toEqual(invalidName);
    expect(await send('SKILL.md', base64(markdown('my-long', 'x'.repeat(66_000))))).toEqual(
      invalid,
    );
    expect(await send('SKILL.md', `${base64(markdown('my-notes'))}!`)).toEqual(invalid);
    expect(await send('my.zip', base64(markdown('my-notes')))).toEqual(invalid);
    const two = new JSZip()
      .file('a/SKILL.md', markdown('my-a'))
      .file('../b/SKILL.md', markdown('my-b'));
    expect(await send('two.zip', base64(await two.generateAsync({ type: 'uint8array' })))).toEqual(
      invalid,
    );
    // Small as it is sent, far too large unpacked.
    const bomb = new JSZip().file('SKILL.md', markdown('my-bomb', 'x'.repeat(20_000_000)));
    const packed = await bomb.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    expect(await send('bomb.zip', base64(packed))).toEqual(invalid);
    // One byte more than 1 MiB still fits the contract's limit on the text.
    expect(await send('SKILL.md', base64('x'.repeat(1_048_577)))).toEqual({
      status: 413,
      code: 'SKILL_INVALID',
    });

    expect(await recorded(ownerId)).toEqual([]);
    expect(await add(client, 'my-notes', undefined, 'add')).toMatchObject({ duplicate: false });
  });

  it('gives a name once and keeps the limit, also for requests at once', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const same = await Promise.allSettled(
      ['one', 'two', 'three', 'four'].map((text) => add(client, 'my-notes', text)),
    );
    expect(same.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    for (const result of same) {
      if (result.status === 'fulfilled') continue;
      expect(result.reason).toMatchObject({ status: 409, code: 'SKILL_DUPLICATE' });
    }

    for (let index = 1; index < LIMIT - 2; index += 1)
      await createUserSkill(ownerId, input(`my-${index}`));
    const last = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => add(client, `my-last-${index}`)),
    );
    expect(last.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
    for (const result of last) {
      if (result.status === 'fulfilled') continue;
      expect(result.reason).toMatchObject({ status: 409, code: 'SKILL_LIMIT_REACHED' });
    }
    expect(await own(client)).toHaveLength(LIMIT);
  });

  it('deletes no built-in skill, and no skill of another owner', async () => {
    const [client, other] = [kernel.as(owner()), kernel.as(owner())];
    const { id } = (await add(client, 'my-notes')).resource;
    const builtin = (await client.listSkills()).skills[0]!;
    const remove = (from: RuntimeClient, skill: string) =>
      refusal(from.deleteSkill({ id: skill, idempotencyKey: 'delete' }));

    expect(await remove(client, builtin.id)).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(await remove(other, id)).toEqual(NOT_FOUND);
    expect(await remove(client, 'usk_missing')).toEqual(NOT_FOUND);
    expect(await refusal(other.getSkill({ id }))).toEqual(NOT_FOUND);
    expect(await refusal(other.downloadSkill({ id }))).toEqual(NOT_FOUND);
    expect(await own(other)).toEqual([]);
    expect(await own(client)).toHaveLength(1);
  });

  it('announces what a page and the agent change', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const { cursor } = await announced(client);
    const { id } = (await add(client, 'my-notes')).resource;
    const after = await announced(client, cursor);
    expect(after.skills).toEqual([[id, 1]]);

    // As a tool of the agent does it.
    const made = await createUserSkill(ownerId, input('my-own', 'Before'));
    const edit = [{ op: 'set' as const, path: '/title', value: 'Edited' }];
    expect((await patchUserSkill(ownerId, made.id, edit)).changed).toBe(true);
    const latest = await announced(client, after.cursor);
    expect(latest.skills).toEqual([[made.id, 2]]);
    // An edit that changes nothing is no news.
    expect((await patchUserSkill(ownerId, made.id, edit)).changed).toBe(false);
    expect((await announced(client, latest.cursor)).skills).toEqual([]);
  });

  it('wakes an open stream when the agent adds a skill', async () => {
    const ownerId = owner();
    const leave = new AbortController();
    const response = await kernel
      .as(ownerId)
      .streamNotifications({ tail: true }, { signal: leave.signal });
    const frames = readFrames<NotificationFrame>(response)[Symbol.asyncIterator]();
    expect((await frames.next()).value).toMatchObject({ type: 'caught_up' });
    const began = performance.now();
    const made = await createUserSkill(ownerId, input('my-own'));
    expect((await frames.next()).value).toMatchObject({ resource: { type: 'skill', id: made.id } });
    // Well before the fallback poll.
    expect(performance.now() - began).toBeLessThan(2_500);
    leave.abort();
  });

  it('moves with a claim, after which the old identity is refused and an agent run goes on', async () => {
    const [from, to] = [visitor(), owner()];
    const [old, account] = [kernel.as(from), kernel.as(to)];
    const { id } = (await add(old, 'my-notes', undefined, 'add')).resource;
    const { cursor } = await announced(account);
    await claimOwner(from, to);

    for (const call of [
      () => old.listSkills(),
      () => old.getSkill({ id }),
      () => old.downloadSkill({ id }),
      () => add(old, 'my-late'),
      () => old.deleteSkill({ id, idempotencyKey: newKey() }),
    ]) {
      expect(await refusal(call())).toEqual(RETIRED);
    }
    const claimed = await announced(account, cursor);
    expect(claimed.skills).toEqual([[id, 2]]);
    // The key still answers for the account it was claimed into.
    expect(await add(account, 'my-notes', undefined, 'add')).toMatchObject({
      duplicate: true,
      resource: { id },
    });

    const late = await createUserSkill(from, input('my-late'));
    expect(late.ownerId).toBe(to);
    expect((await announced(account, claimed.cursor)).skills).toEqual([[late.id, 1]]);
  });

  it('writes no key and no skill to its log', async () => {
    const written: unknown[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => void written.push(args)),
    );
    try {
      const client = kernel.as(owner());
      const key = 'a-key-to-look-for';
      await add(client, 'my-notes', 'text to look for', key);
      await refusal(add(client, 'my-notes', 'other text to look for', newKey()));
      await refusal(add(client, 'my-notes', 'other text to look for', key));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(JSON.stringify(written)).not.toMatch(/to-look-for|to look for/);
    expect(JSON.stringify(written)).not.toContain(SERVICE_KEY);
  });
});
