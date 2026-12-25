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
  readFrames,
  type NotificationFrame,
  type ResourceChanged,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { claimOwner } from '@/lib/persistence/owner-claims';
import {
  getBackgroundDocumentStore,
  getOwnerScopedDocumentStore,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  hasAgentEventWakeupSubscriber,
  notifyDurableAgentEvent,
} from '@/lib/server/agent-runtime/event-notify-bus';
import { openRunStreamsOf } from '@/lib/server/generation/run/sse';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { NOTIFICATION_SOURCES } from '@/lib/server/notifications/sources';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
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
        expect(hasAgentEventWakeupSubscriber({ kind: 'owner-resources', ownerId: mine })).toBe(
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

  it('ends for an identity that is claimed, and only once that is known', async () => {
    const anonymous = `anon:${crypto.randomUUID()}`;
    const account = owner();
    const client = kernel.as(anonymous);
    const stream = async () => {
      const frames: NotificationFrame[] = [];
      for await (const frame of readFrames<NotificationFrame>(await client.streamNotifications()))
        frames.push(frame);
      return frames;
    };
    const streams = [stream(), stream()];
    await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(2), UNTIL);

    // A record that cannot be read says nothing about the identity: no stream
    // ends or is refused, and all go on once it can be.
    let during: Response;
    await kernel.pool.query('ALTER TABLE owner_merges RENAME TO owner_merges_away');
    try {
      await notifyDurableAgentEvent(kernel.pool, { kind: 'owner-resources', ownerId: anonymous });
      during = await client.streamNotifications();
      await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(3), UNTIL);
    } finally {
      await kernel.pool.query('ALTER TABLE owner_merges_away RENAME TO owner_merges');
    }
    expect(await framesUntil<NotificationFrame>(during, caughtUp)).toHaveLength(1);
    await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(2), UNTIL);

    const claimed = performance.now();
    await claimOwner(anonymous, account, { toKind: 'user' });
    for (const frames of await Promise.all(streams)) {
      expect(frames.map(({ type }) => type)).toEqual(['caught_up']);
    }
    // Woken by the claim, not found by the poll.
    expect(performance.now() - claimed).toBeLessThan(3_000);
    await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(0), UNTIL);

    const answer = await kernel.fetch(anonymous, '/v1/notifications');
    expect(answer.status).toBe(403);
    const text = await answer.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'OWNER_RETIRED' } });
    expect(text).not.toContain(account);
    await expect(client.streamNotifications()).rejects.toMatchObject({
      status: 403,
      code: 'OWNER_RETIRED',
    });
  }, 20_000);

  describe('of courses and folders', () => {
    const page = (stageId: string, id: string, title = 'Page') => ({
      id,
      stageId,
      type: 'quiz',
      title,
      order: 1,
      content: { type: 'quiz', questions: [] },
    });
    /** Saved whole, as the editor does. */
    async function save(ownerId: string, id: string, title?: string) {
      const store = await getOwnerScopedDocumentStore(ownerId);
      const stage = { id, name: 'Saved', createdAt: 1, updatedAt: 1 };
      await store.saveDocument({ stage, scenes: [page(id, 'p1', title)] } as never);
      return store;
    }
    const names = ({ changes }: { changes: ResourceChanged[] }) =>
      changes.map(({ resource, resourceSeq }) => [resource.type, resource.id, resourceSeq]);
    const newKey = () => `key-${(serial += 1)}`;
    const courseSeq = async (client: RuntimeClient, id: string) =>
      (await client.getCourseSnapshot({ id })).seq;

    /** Courses and a deleted folder from before the owner ever opened a stream. */
    async function older(ownerId: string, count: number) {
      const template = `${ownerId}-template`;
      await save(ownerId, template);
      await kernel.pool.query(
        `INSERT INTO document_stages (id, name, created_at, updated_at, data)
         SELECT $1 || '-' || n, name, 1, 1, data
           FROM document_stages, generate_series(1, $3::int) n WHERE id = $2`,
        [ownerId, template, count],
      );
      await kernel.pool.query(
        `INSERT INTO stage_meta (stage_id, owner_id, deleted_at)
         SELECT $1 || '-' || n, $1, CASE WHEN n % 2 = 0 THEN now() END
           FROM generate_series(1, $2::int) n`,
        [ownerId, count],
      );
      const store = await getOwnerScopedDocumentStore(ownerId);
      await store.createFolder('gone', 'Gone');
      await store.deleteFolder('gone', 'ungroup');
    }

    it('names what the editor, an agent and a command change, once each', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      let { cursor } = await backlog(client);
      const next = async () => {
        const read = await backlog(client, cursor);
        cursor = read.cursor;
        return names(read);
      };

      await save(ownerId, `${ownerId}-course`);
      const id = `${ownerId}-course`;
      expect(await next()).toEqual([['course', id, await courseSeq(client, id)]]);
      const agent = await getBackgroundDocumentStore(ownerId);
      for (const title of ['One', 'Two', 'Three']) {
        await agent.putScene(id, page(id, 'p2', title) as never);
      }
      expect(await next()).toEqual([['course', id, await courseSeq(client, id)]]);
      const renamed = await client.renameCourse({
        id,
        idempotencyKey: newKey(),
        body: { name: 'Renamed' },
      });
      expect(await next()).toEqual([['course', id, renamed.seq]]);
      expect(await next()).toEqual([]);

      const body = { name: 'Science' };
      const folder = await client.createFolder({ idempotencyKey: newKey(), body });
      const folderId = folder.resource.id;
      expect(await next()).toEqual([['folder', folderId, 1]]);
      const moved = await client.moveCourse({
        id,
        idempotencyKey: newKey(),
        body: { folderId },
      });
      expect(await next()).toEqual([['course', id, moved.seq]]);
      // The course in the folder leaves it, which is a change of the course.
      const emptied = await client.deleteFolder({ id: folderId, idempotencyKey: newKey() });
      expect((await next()).sort()).toEqual([
        ['course', id, await courseSeq(client, id)],
        ['folder', folderId, emptied.seq],
      ]);
      const deleted = await client.deleteCourse({ id, idempotencyKey: newKey() });
      expect(await next()).toEqual([['course', id, deleted.seq]]);
      await expect(client.getCourseSnapshot({ id })).rejects.toMatchObject({ status: 404 });
    });

    it('names a course that came and went between two reads: a list may have shown it', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const { cursor } = await backlog(client);
      const body = { name: 'Short' };
      const { id } = (await client.createCourse({ idempotencyKey: newKey(), body })).resource;
      const { seq } = await client.deleteCourse({ id, idempotencyKey: newKey() });
      expect(names(await backlog(client, cursor))).toEqual([['course', id, seq]]);
    });

    it('starts an older library where it is, whoever connects first', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const run = await start(client, 'before');
      await older(ownerId, 1_200);

      const began = performance.now();
      const readers = await Promise.all(Array.from({ length: 5 }, () => backlog(client)));
      // None of them failed on the others and waited for the fallback poll.
      expect(performance.now() - began).toBeLessThan(4_000);
      for (const reader of readers) {
        expect(names(reader)).toEqual([['generation', run, 1]]);
        expect(reader.cursor).toBe(1);
      }
      const { rows } = await kernel.pool.query(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE seq > 0)::int AS sent, min(seq)::int AS low
           FROM owner_notifications WHERE owner_id = $1`,
        [ownerId],
      );
      // The run; the courses with their template, the folder, and a mark for each kind but runs.
      const marks = NOTIFICATION_SOURCES.length - 1;
      expect(rows).toEqual([{ n: 1 + 1_201 + 1 + marks, sent: 1, low: -1_201 - marks }]);

      // From here on an old course is like any other.
      const [changed, removed] = [`${ownerId}-1`, `${ownerId}-3`];
      const agent = await getBackgroundDocumentStore(ownerId);
      await agent.putScene(changed, page(changed, 'p1', 'New') as never);
      await client.deleteCourse({ id: removed, idempotencyKey: newKey() });
      const after = await backlog(client, 1);
      expect(after.changes.map((change) => [change.seq, change.resource.id])).toEqual([
        [2, changed],
        [3, removed],
      ]);
      // Neither does a client without a cursor hear of the rest later.
      expect((await backlog(client)).changes).toHaveLength(3);
    });

    it('leaves the first number of an owner with old courses only to the next change', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      await older(ownerId, 4);
      expect(await backlog(client)).toEqual({ changes: [], from: 0, cursor: 0 });
      // A server from before courses were announced counts on from this.
      const { rows } = await kernel.pool.query(
        'SELECT max(seq)::int AS newest FROM owner_notifications WHERE owner_id = $1',
        [ownerId],
      );
      expect(rows).toEqual([{ newest: 0 }]);
      const run = await start(client, 'a');
      expect(await backlog(client)).toMatchObject({
        changes: [{ seq: 1, resource: { type: 'generation', id: run } }],
        cursor: 1,
      });
    });

    it('does not skip a course whose change began earlier and committed later', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const [slow, quick] = [`${ownerId}-slow`, `${ownerId}-quick`];
      await save(ownerId, slow);
      await save(ownerId, quick);
      const { cursor } = await backlog(client);
      const late = await kernel.pool.connect();
      await late.query('BEGIN');
      await late.query('UPDATE document_stages SET updated_at = 2 WHERE id = $1', [slow]);
      await save(ownerId, quick, 'New');
      const between = await backlog(client, cursor);
      expect(between.changes.map((change) => change.resource.id)).toEqual([quick]);
      await finish(late, 'COMMIT');
      const after = await backlog(client, between.cursor);
      expect(after.changes.map((change) => change.resource.id)).toEqual([slow]);
    });

    it('announces claimed courses and folders to the account', async () => {
      const anonymous = `anon:${crypto.randomUUID()}`;
      const account = owner();
      const client = kernel.as(account);
      const { cursor } = await backlog(client);
      const id = `${account}-claimed`;
      const store = await save(anonymous, id);
      await store.createFolder('folder-claimed', 'Science');
      const response = await client.streamNotifications({ afterSeq: cursor });
      const live = framesUntil<NotificationFrame>(
        response,
        (frame) => changed(frame) && frame.seq === cursor + 2,
      );
      await vi.waitFor(
        () =>
          expect(hasAgentEventWakeupSubscriber({ kind: 'owner-resources', ownerId: account })).toBe(
            true,
          ),
        UNTIL,
      );
      await claimOwner(anonymous, account, { toKind: 'user' });
      expect(names({ changes: (await live).filter(changed) }).sort()).toEqual([
        ['course', id, await courseSeq(client, id)],
        ['folder', 'folder-claimed', 2],
      ]);
    });

    it('never names a course of another owner, listed by the host or not', async () => {
      const [mine, theirs] = [owner(), owner()];
      const client = kernel.as(mine);
      const id = `${theirs}-shared`;
      await save(theirs, id);
      resetPersistenceHooksForTests();
      configurePersistenceHooks({
        name: 'test-host',
        library: { name: 'shared', list: async () => [id] },
      });
      try {
        expect((await client.listCourses()).courses.map((course) => course.id)).toEqual([id]);
        const { cursor } = await backlog(client);
        await save(theirs, id, 'New');
        expect((await backlog(client, cursor)).changes).toEqual([]);
        expect((await backlog(client)).changes).toEqual([]);
      } finally {
        resetPersistenceHooksForTests();
      }
    });

    it('skips the backlog on request, and goes on from a cursor all the same', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      await backlog(client);
      await save(ownerId, `${ownerId}-a`);
      await save(ownerId, `${ownerId}-b`);
      const tail = async (query: { afterSeq?: number }) =>
        framesUntil<NotificationFrame>(
          await client.streamNotifications({ ...query, tail: true }),
          caughtUp,
        );
      expect(await tail({})).toEqual([{ type: 'caught_up', from: 2, seq: 2 }]);
      expect(await tail({ afterSeq: 0 })).toEqual([{ type: 'caught_up', from: 2, seq: 2 }]);
      expect((await tail({ afterSeq: 1 })).filter(changed).map(({ seq }) => seq)).toEqual([2]);
      // An EventSource connects to the same address again, with the last id it saw.
      const again = await kernel.fetch(ownerId, '/v1/notifications?tail=true', {
        headers: { 'last-event-id': '1' },
      });
      const frames = await framesUntil<NotificationFrame>(again, caughtUp);
      expect(frames.filter(changed).map(({ seq }) => seq)).toEqual([2]);
      const full = await framesUntil<NotificationFrame>(
        await client.streamNotifications({ tail: false }),
        caughtUp,
      );
      expect(full).toHaveLength(3);
      expect((await kernel.fetch(ownerId, '/v1/notifications?tail=1')).status).toBe(400);
    });

    it('wakes an open stream on every save, and reads for a burst of them now and then', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const id = `${ownerId}-live`;
      const store = await save(ownerId, id);
      const leave = new AbortController();
      const response = await client.streamNotifications({ tail: true }, { signal: leave.signal });
      const frames: ResourceChanged[] = [];
      let attached = false;
      const reading = (async () => {
        for await (const frame of readFrames<NotificationFrame>(response)) {
          if (changed(frame)) frames.push(frame);
          else attached = true;
        }
      })().catch(() => {});
      await vi.waitFor(() => expect(attached).toBe(true), UNTIL);

      const began = performance.now();
      let writes = 0;
      while (performance.now() - began < 1_000) {
        await store.putScene(id, page(id, 'p1', `Title ${writes}`) as never);
        writes += 1;
      }
      const latest = await courseSeq(client, id);
      // Well before the fallback poll.
      await vi.waitFor(() => expect(frames.at(-1)?.resourceSeq).toBe(latest), {
        timeout: 2_500,
        interval: 20,
      });
      expect(writes).toBeGreaterThan(10);
      expect(frames.length).toBeLessThanOrEqual(8);
      leave.abort();
      await reading;
    });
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
