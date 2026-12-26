import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CourseHooks } from '@/lib/server/persistence-hooks/types';

/**
 * `courses.authorizeCreate` and `courses.onCreated`, end to end: the real
 * routes, Runtime and owner-bound store on an in-memory PostgreSQL. When they are
 * asked and about whom has its own suite (`host-create-hooks.test.ts`).
 */

class PGlitePool {
  constructor(readonly db: PGlite) {}

  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }

  async connect() {
    return { query: (text: string, params?: unknown[]) => this.query(text, params), release() {} };
  }

  on() {}

  async end() {
    await this.db.close();
  }
}

const COOKIE = '11111111-1111-4111-8111-111111111111';
const OWNER = `anon:${COOKIE}`;

const courseDocument = (id: string) => ({
  stage: { id, name: id, createdAt: 1, updatedAt: 1 },
  scenes: [],
  outline: { outlines: [], generationComplete: false, createdAt: 1, updatedAt: 1 },
});

describe('course hooks', () => {
  let pool: PGlitePool;
  let runtime: { close(): Promise<void> } | undefined;

  const resetHooks = async () =>
    (await import('@/lib/server/persistence-hooks/registry')).resetPersistenceHooksForTests();

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', `postgres://course-hooks-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    await resetHooks();
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await runtime?.close();
    runtime = undefined;
    await resetHooks();
    await pool.end();
    vi.unstubAllEnvs();
  });

  async function configure(courses: CourseHooks) {
    const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
    configurePersistenceHooks({ name: 'test-host', courses });
  }

  async function putDocument(id: string): Promise<Response> {
    const { handlePersistenceRequest } = await import('@/app/api/persistence/[...path]/route');
    return handlePersistenceRequest(
      new Request(`http://localhost/api/persistence/documents/${id}`, {
        method: 'PUT',
        headers: { cookie: `anonymous_id=${COOKIE}`, 'content-type': 'application/json' },
        body: JSON.stringify(courseDocument(id)),
      }),
      { poolFactory: () => pool as never },
    );
  }

  async function createCourse(): Promise<Response> {
    const { startTestRuntime, v1 } = await import('../helpers/web-runtime');
    // Started on first use, after the hooks are configured.
    runtime ??= await startTestRuntime();
    return v1('POST', '/courses', { cookie: `anonymous_id=${COOKIE}` }, { name: 'New course' });
  }

  async function backgroundStore() {
    const { getBackgroundDocumentStore } =
      await import('@/lib/server/agent-runtime/owner-scoped-documents');
    return getBackgroundDocumentStore(OWNER);
  }

  const courses = async () =>
    (
      await pool.query(
        `SELECT m.stage_id AS id, a.attributes FROM stage_meta m
           LEFT JOIN course_host_attributes a ON a.stage_id = m.stage_id ORDER BY m.stage_id`,
      )
    ).rows;
  const strayRows = async () =>
    (
      await pool.query(
        `SELECT (SELECT COUNT(*) FROM document_stages)::int
              + (SELECT COUNT(*) FROM course_host_attributes)::int AS n`,
      )
    ).rows[0];

  it('stores the attributes with the course and tells the host once it committed', async () => {
    const events: unknown[] = [];
    const authorizeCreate = vi.fn<NonNullable<CourseHooks['authorizeCreate']>>(async () => ({
      allow: true,
      attributes: { plan: 'pro' },
    }));
    await configure({
      authorizeCreate,
      onCreated: async (event) => {
        // The host's own connection sees the committed course.
        events.push({ event, stored: await courses() });
      },
    });
    expect((await putDocument('course-1')).status).toBe(204);
    const context = {
      actor: { source: 'request', ownerId: OWNER, principal: { ownerId: OWNER } },
      courseId: 'course-1',
    };
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(authorizeCreate.mock.calls).toEqual([
      [expect.objectContaining({ courseId: 'course-1' })],
    ]);
    expect(events).toMatchObject([
      {
        event: { ...context, attributes: { plan: 'pro' } },
        stored: [{ id: 'course-1', attributes: { plan: 'pro' } }],
      },
    ]);

    // Saving the course again is an update.
    expect((await putDocument('course-1')).status).toBe(204);
    expect(authorizeCreate).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
  });

  it('keeps no attributes row when the host attached none', async () => {
    const onCreated = vi.fn();
    await configure({ onCreated });
    expect((await createCourse()).status).toBe(202);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated.mock.calls[0]![0]).toMatchObject({ attributes: {} });
    await expect(courses()).resolves.toEqual([{ id: expect.any(String), attributes: null }]);
  }, 30_000);

  it('refuses with the host’s message on a request and a fixed one in the background', async () => {
    const onCreated = vi.fn();
    await configure({
      authorizeCreate: async () => ({ allow: false, message: 'plan limit reached' }),
      onCreated,
    });
    const put = await putDocument('course-1');
    expect(put.status).toBe(403);
    await expect(put.json()).resolves.toMatchObject({
      error: { code: 'CREATE_REFUSED', message: 'plan limit reached' },
    });
    const post = await createCourse();
    expect(post.status).toBe(403);
    await expect(post.json()).resolves.toMatchObject({ error: { code: 'CREATE_REFUSED' } });
    await expect(
      (await backgroundStore()).saveDocument(courseDocument('course-2') as never),
    ).rejects.toMatchObject({
      code: 'CREATE_REFUSED',
      message: 'course creation was refused by this deployment',
    });
    await expect(strayRows()).resolves.toEqual({ n: 0 });
    expect(onCreated).not.toHaveBeenCalled();
  }, 30_000);

  it('creates nothing when the admission fails or answers something malformed', async () => {
    const answers: (() => unknown)[] = [
      () => {
        throw new Error('host is down');
      },
      () => undefined,
      () => ({ allow: true, attributes: { count: 1 } }),
      () => ({ allow: true, attributes: { note: 'x'.repeat(8 * 1024) } }),
    ];
    const authorizeCreate = vi.fn(async () => answers.shift()!() as never);
    const onCreated = vi.fn();
    await configure({ authorizeCreate, onCreated });
    const store = await backgroundStore();
    for (const message of [
      'host is down',
      /must resolve \{ allow: true \}/,
      /not a \{ \[key\]: string \} object/,
      /at most 8192 are kept/,
    ]) {
      await expect(store.saveDocument(courseDocument('course-1') as never)).rejects.toThrow(
        message,
      );
    }
    await expect(strayRows()).resolves.toEqual({ n: 0 });
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('fails a creation whose admission does not answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await configure({
      authorizeCreate: () => {
        queueMicrotask(() => vi.advanceTimersByTime(5_000));
        return new Promise(() => {});
      },
    });
    await expect(
      (await backgroundStore()).saveDocument(courseDocument('course-1') as never),
    ).rejects.toThrow('did not answer within 5000 ms');
    await expect(strayRows()).resolves.toEqual({ n: 0 });
  });

  it('keeps neither attributes nor a notification of a creation that fails later', async () => {
    const onCreated = vi.fn();
    await configure({
      authorizeCreate: async () => ({ allow: true, attributes: { plan: 'pro' } }),
      onCreated,
    });
    await expect(
      (await backgroundStore()).createDocument(courseDocument('course-1') as never, {
        inTransaction: async () => {
          throw new Error('checkpoint failed');
        },
      }),
    ).rejects.toThrow('checkpoint failed');
    await expect(strayRows()).resolves.toEqual({ n: 0 });
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('keeps the course when onCreated fails', async () => {
    const onCreated = vi.fn(async () => {
      throw new Error('host table is locked');
    });
    await configure({ onCreated });
    expect((await putDocument('course-1')).status).toBe(204);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    await expect(courses()).resolves.toEqual([{ id: 'course-1', attributes: null }]);
  });
});
