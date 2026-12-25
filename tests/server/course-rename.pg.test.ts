/**
 * Renaming and deleting one course on a real PostgreSQL, through the route and
 * the agent tool that do it. A rename writes the course's name (and the
 * description the agent gives) and nothing else, so what another writer
 * commits meanwhile -- a page, a roster -- stays.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DELETE, PATCH } from '@/app/api/stages/[id]/route';
import { GET as LIST } from '@/app/api/stages/route';
import { ensureGenerationRunSchema } from '@/lib/persistence/generation-runs';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  buildCurriculumTools,
  probeStageAccess,
} from '@/lib/server/agent-runtime/curriculum-tools';
import {
  getBackgroundDocumentStore,
  getOwnerScopedDocumentStore,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { Scene, Stage } from '@/lib/types/stage';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = 'openmaic_course_rename_test';
/** This suite's connections, told apart from other suites' in `pg_stat_activity`. */
const POOL_NAME = 'course-rename-suite';
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const owner = (visitor: string) => `anon:${visitor}`;

const scene = (stageId: string, id: string, order: number) =>
  ({
    id,
    stageId,
    type: 'quiz',
    title: id,
    order,
    content: { type: 'quiz', questions: [] },
  }) as unknown as Scene;

describe.skipIf(!contractUrl)('renaming and deleting a course on PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  const previousEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    ASSET_S3_BUCKET: process.env.ASSET_S3_BUCKET,
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({
      connectionString: contractUrl,
      options: `-c search_path=${TEST_SCHEMA}`,
      application_name: POOL_NAME,
    });
    const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=course-rename`;
    process.env.DATABASE_URL = databaseUrl;
    process.env.ASSET_S3_BUCKET = '';
    await getServerPersistenceProvider(databaseUrl, () => pool);
    await ensureGenerationRunSchema(pool);
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  async function createCourse(visitor = ALICE): Promise<string> {
    const id = `course-${randomUUID()}`;
    const store = await getOwnerScopedDocumentStore(owner(visitor));
    await store.createDocument({
      stage: { id, name: 'Before', description: 'Kept', createdAt: 1, updatedAt: 1 } as Stage,
      scenes: [scene(id, 'page-1', 1), scene(id, 'page-2', 2)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    });
    return id;
  }

  async function call(
    handler: typeof PATCH,
    method: 'PATCH' | 'DELETE',
    id: string,
    visitor: string,
    body?: unknown,
  ) {
    const request = new NextRequest(`http://localhost/api/stages/${encodeURIComponent(id)}`, {
      method,
      headers: { cookie: `anonymous_id=${visitor}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return handler(request, { params: Promise.resolve({ id }) });
  }
  const rename = (id: string, name: string, visitor = ALICE) =>
    call(PATCH, 'PATCH', id, visitor, { name });
  const remove = (id: string, visitor = ALICE) => call(DELETE, 'DELETE', id, visitor);

  async function agentRename(id: string, args: { name: string; description?: string }) {
    const tool = buildCurriculumTools({
      store: (await getBackgroundDocumentStore(owner(ALICE))) as never,
      ownerId: owner(ALICE),
      sessionId: 'session-1',
      stageAccess: (stageId) => probeStageAccess(owner(ALICE), stageId),
    }).find((candidate) => candidate.name === 'rename_stage')!;
    return (await tool.execute('call-1', { stageId: id, ...args } as never)) as unknown as {
      isError?: boolean;
      content: { text: string }[];
    };
  }

  const load = async (id: string) =>
    (await (await getOwnerScopedDocumentStore(owner(ALICE))).loadDocument(id))!;
  const pagesOf = async (id: string) => (await load(id)).scenes.map((page) => page.id);
  const revisionOf = async (id: string) =>
    Number(
      (await pool.query('SELECT rev FROM document_stage_revision WHERE stage_id = $1', [id]))
        .rows[0]!.rev,
    );

  /**
   * Run `write` while another transaction holds the course, and once `write`
   * waits to store, commit `meanwhile` there: a writer that decided what to
   * store before then stores it over what `meanwhile` committed. The shared
   * row lock is the one a read of the course takes, so reads go through.
   */
  async function commitUnder(
    id: string,
    meanwhile: (client: Pick<Client, 'query'>) => Promise<unknown>,
    write: () => Promise<unknown>,
  ) {
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM stage_meta WHERE stage_id = $1 FOR SHARE', [id]);
      const writing = write();
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                `SELECT 1 FROM pg_stat_activity
                  WHERE application_name = $1 AND wait_event_type = 'Lock'`,
                [POOL_NAME],
              )
            ).rows.length,
          { timeout: 10_000, interval: 10 },
        )
        .toBe(1);
      await meanwhile(other);
      await other.query('COMMIT');
      return await writing;
    } catch (error) {
      await other.query('ROLLBACK');
      throw error;
    } finally {
      other.release();
    }
  }

  const addPage = (id: string) => (client: Pick<Client, 'query'>) =>
    client.query(
      `INSERT INTO document_scenes (stage_id, id, scene_order, data)
       VALUES ($1, 'page-3', 3, $2::jsonb)`,
      [id, JSON.stringify(scene(id, 'page-3', 3))],
    );
  const setRoster = (id: string) => (client: Pick<Client, 'query'>) =>
    client.query(
      `UPDATE document_stages SET data = data || '{"agentIds":["teacher-2"]}'::jsonb WHERE id = $1`,
      [id],
    );

  const RENAMES: [string, (id: string) => Promise<unknown>][] = [
    ['PATCH /api/stages/[id]', (id) => rename(id, 'After')],
    ['the rename_stage tool', (id) => agentRename(id, { name: 'After' })],
  ];

  describe.each(RENAMES)('%s', (_name, renameTo) => {
    it('keeps a page another writer commits while the rename is in flight', async () => {
      const id = await createCourse();
      await commitUnder(id, addPage(id), () => renameTo(id));
      expect(await pagesOf(id)).toEqual(['page-1', 'page-2', 'page-3']);
      expect((await load(id)).stage.name).toBe('After');
    });

    it('keeps a roster another writer commits while the rename is in flight', async () => {
      const id = await createCourse();
      await commitUnder(id, setRoster(id), () => renameTo(id));
      expect((await load(id)).stage).toMatchObject({ name: 'After', agentIds: ['teacher-2'] });
    });
  });

  it('keeps every page written at the same time as a rename', async () => {
    const id = await createCourse();
    const store = await getOwnerScopedDocumentStore(owner(ALICE));
    const added = Array.from({ length: 20 }, (_, index) => `added-${index}`);
    for (const [index, page] of added.entries()) {
      const [response] = await Promise.all([
        rename(id, `Name ${index}`),
        store.putScene(id, scene(id, page, 10 + index)),
      ]);
      expect(response.status).toBe(200);
    }
    const kept = await pagesOf(id);
    expect(added.filter((page) => !kept.includes(page))).toEqual([]);
  });

  it('changes the name and the time, and leaves the rest of the course as it was', async () => {
    const id = await createCourse();
    const before = await load(id);
    const startedAt = Date.now();
    const response = await rename(id, '  After "quoted"  ');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, name: 'After "quoted"' });

    const after = await load(id);
    expect(after).toEqual({
      ...before,
      stage: { ...before.stage, name: 'After "quoted"', updatedAt: after.stage.updatedAt },
    });
    expect(after.stage.updatedAt).toBeGreaterThanOrEqual(startedAt);
  });

  it('replaces the description only when the tool is given one', async () => {
    const id = await createCourse();
    expect((await agentRename(id, { name: 'One' })).isError).toBeUndefined();
    expect((await load(id)).stage).toMatchObject({ name: 'One', description: 'Kept' });
    await agentRename(id, { name: 'Two', description: 'New' });
    expect((await load(id)).stage).toMatchObject({ name: 'Two', description: 'New' });
    const listed = await (await getOwnerScopedDocumentStore(owner(ALICE))).listDocuments();
    expect(listed.find((course) => course.id === id)).toMatchObject({
      name: 'Two',
      description: 'New',
    });
  });

  it('moves the course revision, wakes its readers and lists it as just updated', async () => {
    const id = await createCourse();
    const newer = await createCourse();
    const wakeups: string[] = [];
    const listener = new Client({ connectionString: contractUrl });
    await listener.connect();
    try {
      listener.on('notification', (message) => wakeups.push(message.payload ?? ''));
      await listener.query('LISTEN openmaic_agent_event_wakeup');
      const store = await getOwnerScopedDocumentStore(owner(ALICE));
      const before = (await store.readFreshnessManifest(id))!;
      await rename(id, 'After');
      const after = (await store.readFreshnessManifest(id))!;
      expect(after.rev).toBe(before.rev + 1);
      expect(after.scenes).toEqual(before.scenes);
      await expect
        .poll(() => wakeups.map((payload) => JSON.parse(payload)))
        .toContainEqual({ kind: 'stage', stageId: id });
    } finally {
      await listener.end();
    }

    const response = await LIST(
      new NextRequest('http://localhost/api/stages', {
        headers: { cookie: `anonymous_id=${ALICE}` },
      }),
    );
    const { stages } = (await response.json()) as {
      stages: { id: string; name: string; updatedAt: number }[];
    };
    const listed = (stageId: string) => stages.find((course) => course.id === stageId)!;
    expect(listed(id).name).toBe('After');
    expect(listed(id).updatedAt).toBeGreaterThan(listed(newer).updatedAt);
  });

  it('refuses to rename a course while it is being generated', async () => {
    const id = await createCourse();
    await pool.query(
      `INSERT INTO generation_runs (id, owner_id, input, state, stage_id)
       VALUES ($1, $2, '{}'::jsonb, 'generating', $3)`,
      [`run-${id}`, owner(ALICE), id],
    );
    const response = await rename(id, 'After');
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'COURSE_GENERATING' } });
    await expect(agentRename(id, { name: 'After' })).rejects.toThrow('still being generated');
    expect((await load(id)).stage.name).toBe('Before');
  });

  it('answers a foreign, a missing and a deleted course alike when renaming', async () => {
    const foreign = await createCourse();
    const deleted = await createCourse(BOB);
    expect((await remove(deleted, BOB)).status).toBe(200);
    for (const id of [foreign, deleted, 'no-such-course', 'nul-\u0000']) {
      const response = await rename(id, 'Stolen', BOB);
      expect([id, response.status, await response.text()]).toEqual([id, 404, 'Not found']);
    }
    expect((await load(foreign)).stage.name).toBe('Before');
  });

  it('refuses a retired identity and writes nothing', async () => {
    const retired = randomUUID();
    const id = await createCourse(retired);
    await pool.query('INSERT INTO owner_merges (from_owner_id, to_owner_id) VALUES ($1, $2)', [
      owner(retired),
      'user:alice',
    ]);
    const before = await revisionOf(id);
    const response = await rename(id, 'After', retired);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'OWNER_RETIRED' } });
    expect(await revisionOf(id)).toBe(before);
  });

  it('renames a course stored by an older version, and refuses one stored by a newer', async () => {
    const id = await createCourse();
    await pool.query(`UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`, [id]);
    expect((await rename(id, 'After')).status).toBe(200);
    expect((await load(id)).stage.name).toBe('After');
    expect(await pagesOf(id)).toEqual(['page-1', 'page-2']);

    await pool.query(
      `UPDATE document_stages SET data = data || '{"dslVersion":"99.0.0"}'::jsonb WHERE id = $1`,
      [id],
    );
    const response = await rename(id, 'Again');
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'INVALID_REQUEST' });
  });

  it('refuses a name PostgreSQL cannot store', async () => {
    const id = await createCourse();
    for (const name of ['nul \u0000', 'half \ud800']) {
      expect((await rename(id, name)).status).toBe(400);
    }
    expect((await load(id)).stage.name).toBe('Before');
  });

  it('answers a foreign and a missing course alike when deleting', async () => {
    const id = await createCourse();
    for (const target of [id, 'no-such-course', 'nul-\u0000']) {
      const response = await remove(target, BOB);
      expect([target, response.status, await response.text()]).toEqual([target, 404, 'Not found']);
    }
    expect(await pagesOf(id)).toEqual(['page-1', 'page-2']);

    // The owner's own delete, and a repeat of it, still succeed.
    expect((await remove(id)).status).toBe(200);
    expect((await remove(id)).status).toBe(200);
  });
});
