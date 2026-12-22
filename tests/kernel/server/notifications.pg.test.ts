/**
 * `GET /v1/notifications` on PostgreSQL: the owner's ordered change stream,
 * whatever the order in which the changes commit.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { Value } from 'typebox/value';

import { NotificationFrame as FrameSchema } from '@/runtime/contract';
import {
  createRuntimeClient,
  type NotificationFrame,
  type ResourceChanged,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { hasAgentEventWakeupSubscriber } from '@/lib/server/agent-runtime/event-notify-bus';
import { openRunStreamsOf } from '@/lib/server/generation/run/sse';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { startRuntime } from '@/runtime/start';

import {
  bootKernel,
  drive,
  framesUntil,
  MODEL_CONFIG,
  SERVICE_KEY,
  servicePrincipal,
  type Kernel,
} from './_kernel';

const UNTIL = { timeout: 10_000, interval: 20 };
const body = { requirement: 'Teach photosynthesis' };
const caughtUp = (frame: NotificationFrame) => frame.type === 'caught_up';
const changed = (frame: NotificationFrame): frame is ResourceChanged =>
  frame.type === 'resource_changed';

let serial = 0;
const owner = () => `reader-${(serial += 1)}`;

describe.skipIf(!process.env.PG_CONTRACT_URL)('notifications over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_notifications_test');
  });

  beforeEach(() => {
    vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '50');
    setDeploymentConfigForTests(MODEL_CONFIG);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    setDeploymentConfigForTests();
    await kernel?.close();
  });

  /** What a client that connects after `afterSeq` is told before it is caught up. */
  async function backlog(client: RuntimeClient, afterSeq?: number) {
    const frames = await framesUntil<NotificationFrame>(
      await client.streamNotifications({ afterSeq }),
      caughtUp,
    );
    for (const frame of frames) expect(Value.Check(FrameSchema, frame)).toBe(true);
    const changes = frames.filter(changed);
    expect(changes.map((change) => change.seq)).toEqual(
      changes.map((change) => change.seq).sort((a, b) => a - b),
    );
    const last = frames.at(-1) as { from: number; seq: number };
    return { changes, from: last.from, cursor: last.seq };
  }

  const start = async (client: RuntimeClient, key: string) =>
    (await client.startGeneration({ idempotencyKey: key, body })).resource.id;

  /** Change a run in a transaction of its own that stays open until told. */
  async function openChange(run: string): Promise<PoolClient> {
    const tx = await kernel.pool.connect();
    await tx.query('BEGIN');
    await tx.query('UPDATE generation_runs SET seq = seq + 1, updated_at = now() WHERE id = $1', [
      run,
    ]);
    return tx;
  }

  async function finish(tx: PoolClient, statement: 'COMMIT' | 'ROLLBACK') {
    await tx.query(statement);
    tx.release();
  }

  it('is a feature, and an owner without changes is caught up at once', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('notifications');
    expect(await backlog(kernel.as(owner()))).toEqual({ changes: [], from: 0, cursor: 0 });
  });

  it('names each changed generation once, at its latest change', async () => {
    const client = kernel.as(owner());
    const [one, two] = [await start(client, 'a'), await start(client, 'b')];
    const first = await backlog(client);
    expect(first.changes).toEqual([
      {
        type: 'resource_changed',
        seq: 1,
        resource: { type: 'generation', id: one },
        resourceSeq: 1,
      },
      {
        type: 'resource_changed',
        seq: 2,
        resource: { type: 'generation', id: two },
        resourceSeq: 1,
      },
    ]);
    // Many events, one announcement.
    expect(await drive(one)).toBe('waiting');
    const { seq } = await client.getGenerationSnapshot({ id: one });
    expect(seq).toBeGreaterThan(3);
    expect(await backlog(client, first.cursor)).toEqual({
      changes: [
        {
          type: 'resource_changed',
          seq: 3,
          resource: { type: 'generation', id: one },
          resourceSeq: seq,
        },
      ],
      from: 2,
      cursor: 3,
    });
    // From the beginning: the superseded announcement is not repeated.
    expect((await backlog(client)).changes.map((change) => change.resource.id)).toEqual([two, one]);
    expect((await backlog(client, 3)).changes).toEqual([]);
  });

  it('follows live changes, and only the owner’s own', async () => {
    const [mine, theirs] = [owner(), owner()];
    const client = kernel.as(mine);
    const stream = framesUntil<NotificationFrame>(
      await client.streamNotifications({}),
      (frame) => changed(frame) && frame.resourceSeq > 1,
    );
    await vi.waitFor(
      () =>
        expect(hasAgentEventWakeupSubscriber({ kind: 'generation-run-owner', ownerId: mine })).toBe(
          true,
        ),
      UNTIL,
    );
    await start(kernel.as(theirs), 'x');
    const id = await start(client, 'a');
    await client.cancelGeneration({ id, idempotencyKey: 'c' });
    const frames = await stream;
    expect(frames[0]).toEqual({ type: 'caught_up', from: 0, seq: 0 });
    expect(new Set(frames.filter(changed).map((change) => change.resource.id))).toEqual(
      new Set([id]),
    );
  });

  it('does not skip a change that began earlier and committed later', async () => {
    const client = kernel.as(owner());
    const [slow, quick] = [await start(client, 'slow'), await start(client, 'quick')];
    const { cursor } = await backlog(client);

    // `slow` changes first, but commits only after a reader saw `quick`.
    const late = await openChange(slow);
    await finish(await openChange(quick), 'COMMIT');
    const between = await backlog(client, cursor);
    expect(between.changes.map((change) => change.resource.id)).toEqual([quick]);

    await finish(late, 'COMMIT');
    const after = await backlog(client, between.cursor);
    expect(after.changes.map((change) => [change.resource.id, change.resourceSeq])).toEqual([
      [slow, 2],
    ]);
    expect(after.cursor).toBeGreaterThan(between.cursor);
  });

  it('announces nothing for a change that rolled back, and never waits for one that is open', async () => {
    const client = kernel.as(owner());
    const id = await start(client, 'a');
    const { cursor } = await backlog(client);
    const open = await openChange(id);
    expect((await backlog(client, cursor)).changes).toEqual([]);
    await finish(open, 'ROLLBACK');
    expect(await backlog(client, cursor)).toMatchObject({ changes: [], cursor });
  });

  it('gives concurrent readers the same numbers, each once', async () => {
    const client = kernel.as(owner());
    const ids = await Promise.all(Array.from({ length: 6 }, (_, n) => start(client, `k${n}`)));
    const readers = await Promise.all(Array.from({ length: 6 }, () => backlog(client)));
    for (const reader of readers) expect(reader.changes).toEqual(readers[0]!.changes);
    expect(readers[0]!.changes.map((change) => change.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(readers[0]!.changes.map((change) => change.resource.id))).toEqual(new Set(ids));
  });

  it('loses nothing to readers and writers racing each other', async () => {
    const client = kernel.as(owner());
    const ids = await Promise.all(Array.from({ length: 4 }, (_, n) => start(client, `k${n}`)));
    let writing = true;
    const writers = Promise.all(
      ids.map(async (id) => {
        for (let n = 0; n < 15; n += 1) await finish(await openChange(id), 'COMMIT');
      }),
    ).finally(() => {
      writing = false;
    });
    /** Reconnects with its own cursor, as a client does; keeps the last seq per run. */
    const follow = async () => {
      const seen = new Map<string, number>();
      let cursor = 0;
      let last = false;
      do {
        last = !writing;
        const read = await backlog(client, cursor);
        expect(read.cursor).toBeGreaterThanOrEqual(cursor);
        for (const change of read.changes) seen.set(change.resource.id, change.resourceSeq);
        cursor = read.cursor;
      } while (!last);
      return seen;
    };
    const [one, two] = await Promise.all([follow(), follow(), writers]);
    const expected = new Map(ids.map((id) => [id, 16] as const).sort());
    expect(new Map([...one].sort())).toEqual(expected);
    expect(new Map([...two].sort())).toEqual(expected);
  });

  it('keeps cursors across a restart of the runtime', async () => {
    const id = owner();
    const run = await start(kernel.as(id), 'a');
    const { cursor } = await backlog(kernel.as(id));
    const { seq } = await kernel.as(id).cancelGeneration({ id: run, idempotencyKey: 'c' });
    const again = await startRuntime({
      workers: false,
      env: {
        OPENMAIC_RUNTIME_CONNECTION_FILE: `${kernel.handle.connectionFile}.second`,
        OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
      },
    });
    try {
      const client = createRuntimeClient({
        baseUrl: again.url,
        token: SERVICE_KEY,
        principal: servicePrincipal(id),
      });
      expect((await backlog(client, cursor)).changes).toMatchObject([
        { seq: cursor + 1, resource: { id: run }, resourceSeq: seq },
      ]);
      expect((await backlog(client, cursor + 1)).changes).toEqual([]);
    } finally {
      await again.close();
    }
  });

  it('announces claimed generations to the account, whatever its cursor', async () => {
    const anonymous = 'anon:8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e';
    const account = owner();
    const own = await start(kernel.as(account), 'a');
    const before = await backlog(kernel.as(account));
    expect(before.changes.map((change) => change.resource.id)).toEqual([own]);
    const claimed = [
      await start(kernel.as(anonymous), 'a'),
      await start(kernel.as(anonymous), 'b'),
    ];
    const theirs = await backlog(kernel.as(anonymous));
    expect(theirs.cursor).toBe(2);

    await claimOwner(anonymous, account, { toKind: 'user' });
    const after = await backlog(kernel.as(account), before.cursor);
    expect(after.changes.map((change) => change.resource.id)).toEqual(claimed);
    // The owner's old cursor means nothing here; past the newest number it starts over.
    const beyond = await backlog(kernel.as(account), 99);
    expect(beyond.from).toBe(0);
    expect(beyond.changes.map((change) => change.resource.id)).toEqual([own, ...claimed]);
  });

  it('shares the owner’s stream slots and gives its own back', async () => {
    vi.stubEnv('OPENMAIC_GENERATION_RUN_STREAMS_PER_OWNER', '1');
    const id = owner();
    const run = await start(kernel.as(id), 'a');
    const leave = new AbortController();
    const open = await kernel.as(id).streamNotifications({}, { signal: leave.signal });
    const refused = await kernel.fetch(id, `/v1/generations/${run}/events`);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('5');
    leave.abort();
    await expect(open.text()).rejects.toThrow();
    await vi.waitFor(() => expect(openRunStreamsOf(id)).toBe(0), UNTIL);
  });
});
