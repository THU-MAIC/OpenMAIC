import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CourseHooks } from '@/lib/server/persistence-hooks/types';

/**
 * `courses.authorizeRead` at every way of reading a course: the real routes
 * and stores on an in-memory PostgreSQL. A refused reader must see what it
 * sees for a course that does not exist.
 */

class PGlitePool {
  constructor(readonly db: PGlite) {}

  on() {}

  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }

  async connect() {
    return { query: (text: string, params?: unknown[]) => this.query(text, params), release() {} };
  }

  async end() {
    await this.db.close();
  }
}

const OWNER = '11111111-1111-4111-8111-111111111111';
const READER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const COURSE = `hosted-${randomUUID()}`;
const MISSING = 'no-such-course';

/** The body that stores course `id`, one page with the image `src`. */
function courseWith(id: string, src: string): string {
  const image = { type: 'image', id: 'i', src, left: 0, top: 0, width: 1, height: 1 };
  const theme = {
    backgroundColor: '#fff',
    themeColors: [],
    fontColor: '#333',
    fontName: 'Arial',
  };
  const canvas = {
    id: 'c',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    theme,
    elements: [{ ...image, fixedRatio: true, rotate: 0 }],
  };
  const page = { type: 'slide', title: 'Page', order: 0, content: { type: 'slide', canvas } };
  return JSON.stringify({
    stage: { id, name: 'Course', createdAt: 1, updatedAt: 1 },
    scenes: [{ id: 'p1', stageId: id, ...page }],
    outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
  });
}

describe('courses.authorizeRead', { timeout: 60_000 }, () => {
  let pool: PGlitePool;
  let asset: string;
  let mediaDir: string;
  const asked = vi.fn();

  const resetHooks = async () =>
    (await import('@/lib/server/persistence-hooks/registry')).resetPersistenceHooksForTests();

  /** Again after the course was stored, which the hooks were read for. */
  const configure = async (courses: CourseHooks) => {
    await resetHooks();
    (await import('@/lib/server/persistence-hooks')).configurePersistenceHooks({
      name: 'test-host',
      courses,
    });
  };

  /** A host that refuses {@link READER}. */
  const refuseReader = () =>
    configure({
      async authorizeRead(context) {
        asked(context);
        return { allow: context.principal.ownerId !== `anon:${READER}` };
      },
    });

  const headers = (cookie?: string) => ({
    'content-type': 'application/json',
    ...(cookie ? { cookie: `anonymous_id=${cookie}` } : {}),
  });

  const jsonOf = ({ body }: RequestInit): Record<string, string> =>
    typeof body === 'string' ? { 'content-type': 'application/json' } : {};

  async function persistence(url: string, cookie?: string, init: RequestInit = {}) {
    const { handlePersistenceRequest } = await import('@/app/api/persistence/[...path]/route');
    return handlePersistenceRequest(
      new Request(`http://localhost/api/persistence${url}`, {
        ...init,
        headers: cookie ? { cookie: `anonymous_id=${cookie}`, ...jsonOf(init) } : jsonOf(init),
      }),
      { poolFactory: () => pool as never },
    );
  }

  const request = (cookie?: string, method = 'GET') =>
    new NextRequest('http://localhost/api/test', { method, headers: headers(cookie) });
  const byId = (id: string) => ({ params: Promise.resolve({ id }) });

  /** Every way of reading course `id` that answers over HTTP, by name. */
  const reads: Record<string, (id: string, cookie?: string) => Promise<Response>> = {
    document: (id, cookie) => persistence(`/documents/${id}`, cookie),
    page: (id, cookie) => persistence(`/documents/${id}/scenes/p1`, cookie),
    roster: async (id, cookie) =>
      (await import('@/app/api/stages/[id]/roster/route')).GET(request(cookie), byId(id)),
    meta: async (id, cookie) =>
      (await import('@/app/api/stage-meta/[stageId]/route')).GET(request(cookie), {
        params: Promise.resolve({ stageId: id }),
      }),
  };
  const copy = async (id: string, cookie: string) =>
    (await import('@/app/api/stages/[id]/copy/route')).POST(request(cookie, 'POST'), byId(id));
  const media = async (cookie?: string) =>
    (await import('@/app/api/classroom-media/[classroomId]/[...path]/route')).GET(request(cookie), {
      params: Promise.resolve({ classroomId: COURSE, path: ['media', 'a.png'] }),
    });
  const assetBytes = (cookie: string) => persistence(`/assets/${asset}/content`, cookie);

  beforeEach(async () => {
    vi.resetModules();
    asked.mockReset();
    vi.stubEnv('DATABASE_URL', `postgres://course-read-hook-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    await resetHooks();
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);

    const form = new FormData();
    form.set('meta', new Blob(['{}'], { type: 'application/json' }));
    form.set('bytes', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    const uploaded = await persistence('/assets', OWNER, {
      method: 'POST',
      body: form,
    });
    asset = ((await uploaded.json()) as { id: string }).id;
    const saved = await persistence(`/documents/${COURSE}`, OWNER, {
      method: 'PUT',
      body: courseWith(COURSE, asset),
    });
    expect([uploaded.status, saved.status]).toEqual([201, 204]);

    const { CLASSROOMS_DIR } = await import('@/lib/server/classroom-storage');
    mediaDir = path.join(CLASSROOMS_DIR, COURSE);
    await fs.mkdir(path.join(mediaDir, 'media'), { recursive: true });
    await fs.writeFile(path.join(mediaDir, 'media', 'a.png'), 'bytes');
  }, 60_000);

  afterEach(async () => {
    if (mediaDir) await fs.rm(mediaDir, { recursive: true, force: true });
    await resetHooks();
    await pool.end();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('answers a refused reader as if the course did not exist, wherever it is read', async () => {
    await refuseReader();
    for (const [name, read] of Object.entries(reads)) {
      const [refused, missing] = [await read(COURSE, READER), await read(MISSING, READER)];
      // An answer may repeat the id that was asked for.
      expect([name, refused.status, (await refused.text()).replaceAll(COURSE, MISSING)]).toEqual([
        name,
        missing.status,
        await missing.text(),
      ]);
      expect([name, refused.status]).toEqual([name, 404]);
      expect([name, (await read(COURSE, OTHER)).status]).toEqual([name, 200]);
      expect([name, (await read(COURSE, OWNER)).status]).toEqual([name, 200]);
    }
  });

  it('decides copying, the files of a classroom and media by its id too', async () => {
    await refuseReader();
    expect((await copy(COURSE, READER)).status).toBe(404);
    expect((await copy(COURSE, OTHER)).status).toBe(200);
    for (const read of [media, assetBytes]) {
      expect((await read(READER)).status).toBe(404);
      expect((await read(OTHER)).status).toBe(200);
      expect((await read(OWNER)).status).toBe(200);
    }
    expect((await media(OTHER)).headers.get('cache-control')).toBe('private, no-store');
  });

  it('leaves out of an export the classroom files who exports may not read', async () => {
    await refuseReader();
    const { publicFiles } = await import('@/lib/server/course-export/public-files');
    const load = async (cookie: string) => {
      const files = publicFiles(`anon:${cookie}`, new AbortController().signal);
      const { status } = await files.fetch(`/api/classroom-media/${COURSE}/media/a.png`);
      files.close();
      return status;
    };
    expect(await load(READER)).toBe(403);
    expect(await load(OTHER)).toBe(200);
    expect(await load(OWNER)).toBe(200);
  });

  it('copies the media of a course as who copies it may read them', async () => {
    // A course everyone may read, which names a file of one that READER may not.
    const [naming, open] = ['open-1', 'open-2'];
    const store = (id: string, cookie: string, src: string) =>
      persistence(`/documents/${id}`, cookie, { method: 'PUT', body: courseWith(id, src) });
    expect((await store(naming, OTHER, asset)).status).toBe(204);
    const form = new FormData();
    form.set('meta', new Blob(['{}'], { type: 'application/json' }));
    form.set('bytes', new Blob([new Uint8Array([4, 5])], { type: 'image/png' }));
    const uploaded = await persistence('/assets', OTHER, { method: 'POST', body: form });
    const own = ((await uploaded.json()) as { id: string }).id;
    expect((await store(open, OTHER, own)).status).toBe(204);
    await configure({
      async authorizeRead(context) {
        asked(context);
        const refused = context.principal.ownerId === `anon:${READER}`;
        return { allow: !(refused && context.courseId === COURSE) };
      },
    });

    const copied = async (id: string) => {
      const answer = await copy(id, READER);
      expect(answer.status).toBe(200);
      const { id: copyId } = (await answer.json()) as { id: string };
      const { rows } = await pool.query('SELECT data FROM document_scenes WHERE stage_id = $1', [
        copyId,
      ]);
      const { content } = (rows as { data: ReturnType<typeof JSON.parse> }[])[0]!.data;
      return content.canvas.elements[0].src as string;
    };
    const held = async () =>
      (
        await pool.query('SELECT id FROM asset_entries WHERE principal = $1', [
          `owner:anon:${READER}`,
        ])
      ).rows;

    // Named as before, like a file that is gone, and still not readable.
    expect(await copied(naming)).toBe(asset);
    expect(await held()).toEqual([]);
    expect((await assetBytes(READER)).status).toBe(404);
    // The host is told the reader as its request resolved it.
    const aboutTheFile = asked.mock.calls.filter(([context]) => context.courseId === COURSE);
    expect(aboutTheFile.length).toBeGreaterThan(0);
    for (const [context] of aboutTheFile) {
      expect(context.principal.ownerId).toBe(`anon:${READER}`);
      expect(context.principal.channel).not.toBe('stored');
    }

    const fresh = await copied(open);
    expect(fresh).not.toBe(own);
    expect(await held()).toEqual([{ id: fresh }]);
  });

  it('decides what the Runtime lets a reader do in a course', async () => {
    await refuseReader();
    const { authorizeCourseRead } = await import('@/lib/server/courses/access');
    const { principalFromStoredOwner } = await import('@/lib/server/identity/stored-owner');
    const read = (cookie: string) =>
      authorizeCourseRead(pool as never, principalFromStoredOwner(`anon:${cookie}`), COURSE);
    await expect(read(READER)).rejects.toThrow(`no such course "${COURSE}"`);
    await expect(read(OTHER)).resolves.toEqual({ owned: false });
    await expect(read(OWNER)).resolves.toEqual({ owned: true });
  });

  it('decides reading and saving where a learner is in a course', async () => {
    const { getCourseProgress, putCourseProgress } = await import('@/runtime/handlers/courses');
    const { principalFromStoredOwner } = await import('@/lib/server/identity/stored-owner');
    const context = (cookie: string, id: string) =>
      ({
        caller: { principal: principalFromStoredOwner(`anon:${cookie}`) },
        params: { id },
        body: { sceneId: 'p1', actionIndex: 2 },
      }) as never;
    const read = (cookie: string, id = COURSE) => getCourseProgress(context(cookie, id));
    const save = (cookie: string, id = COURSE) => putCourseProgress(context(cookie, id));
    const saved = async () =>
      (await pool.query("SELECT learner_key, data FROM runtime_sessions WHERE kind = 'playback'"))
        .rows;

    // Saved while it could still read the course: kept as it is, and not shown.
    expect(await save(READER)).toMatchObject({ status: 200 });
    const before = await saved();
    expect(before).toHaveLength(1);
    await refuseReader();
    for (const attempt of [read, save]) {
      const refused = await attempt(READER);
      expect(refused).toMatchObject({ status: 404 });
      expect(refused).toEqual(await attempt(READER, MISSING));
    }
    expect(await saved()).toEqual(before);

    for (const cookie of [OTHER, OWNER]) {
      expect(await save(cookie)).toMatchObject({ status: 200 });
      expect(await read(cookie)).toMatchObject({
        status: 200,
        body: { position: { sceneId: 'p1', actionIndex: 2 } },
      });
    }
  });

  it('decides a legacy shared file by the courses that name it, and leaves one no course names', async () => {
    await refuseReader();
    await pool.query("UPDATE asset_entries SET principal = 'shared' WHERE id = $1", [asset]);
    expect((await assetBytes(READER)).status).toBe(404);
    expect((await assetBytes(OTHER)).status).toBe(200);
    await pool.query('DELETE FROM document_asset_refs WHERE asset_id = $1', [asset]);
    expect((await assetBytes(READER)).status).toBe(200);
  });

  it('decides a legacy shared file by the stored courses while their references are not recorded', async () => {
    await refuseReader();
    // As an upgraded database is until the collector has walked every course.
    await pool.query(
      "UPDATE asset_entries SET principal = 'shared', committed_at = NULL, expires_at = NULL WHERE id = $1",
      [asset],
    );
    await pool.query('DELETE FROM document_asset_refs WHERE asset_id = $1', [asset]);
    expect((await assetBytes(READER)).status).toBe(404);
    expect((await assetBytes(OTHER)).status).toBe(200);
    expect((await assetBytes(OWNER)).status).toBe(200);
    const body = courseWith('own-1', asset);
    const naming = await persistence('/documents/own-1', READER, { method: 'PUT', body });
    expect(naming.status).toBe(403);
    expect((await assetBytes(READER)).status).toBe(404);
    // One that no course names belongs to none, now as later.
    await pool.query('DELETE FROM document_scenes WHERE stage_id = $1', [COURSE]);
    await pool.query("UPDATE document_stages SET data = '{}' WHERE id = $1", [COURSE]);
    expect((await assetBytes(READER)).status).toBe(200);
  });

  it('does not let a refused reader reach a file by naming it in a course of its own', async () => {
    await refuseReader();
    const naming = (id: string, cookie: string) =>
      persistence(`/documents/${id}`, cookie, { method: 'PUT', body: courseWith(id, asset) });
    // Another owner's file: a reference is never recorded.
    expect((await naming('own-1', READER)).status).toBe(204);
    expect((await assetBytes(READER)).status).toBe(404);
    // A legacy shared one: only for who may read a course that uses it.
    await pool.query("UPDATE asset_entries SET principal = 'shared' WHERE id = $1", [asset]);
    const refused = await naming('own-2', READER);
    expect([refused.status, await refused.text()]).toEqual([
      403,
      expect.stringContaining('ASSET_NOT_FOUND'),
    ]);
    expect((await persistence('/documents/own-2', READER)).status).toBe(404);
    expect((await naming('own-3', OTHER)).status).toBe(204);
    const { rows } = await pool.query(
      'SELECT stage_id FROM document_asset_refs WHERE asset_id = $1 ORDER BY stage_id',
      [asset],
    );
    expect(rows).toEqual([{ stage_id: COURSE }, { stage_id: 'own-3' }]);
    expect((await assetBytes(OWNER)).status).toBe(200);
    // The one that named it already goes on with it.
    expect((await naming(COURSE, OWNER)).status).toBe(204);
    expect((await assetBytes(OWNER)).status).toBe(200);
  });

  it('fails a write that names a shared file when the host cannot answer', async () => {
    await configure({ authorizeRead: async () => Promise.reject(new Error('host is down')) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await pool.query("UPDATE asset_entries SET principal = 'shared' WHERE id = $1", [asset]);
    const body = courseWith('own-1', asset);
    const write = await persistence('/documents/own-1', READER, { method: 'PUT', body });
    expect(write.status).toBe(500);
    expect((await persistence('/documents/own-1', READER)).status).toBe(404);
  });

  it('is told who reads which course, and is not asked about its owner', async () => {
    await refuseReader();
    await reads.roster!(COURSE, OWNER);
    await media(OWNER);
    await assetBytes(OWNER);
    expect(asked).not.toHaveBeenCalled();
    await reads.roster!(COURSE, OTHER);
    expect(asked.mock.calls).toEqual([
      [
        {
          principal: expect.objectContaining({ ownerId: `anon:${OTHER}`, kind: 'anonymous' }),
          courseId: COURSE,
          ownerId: `anon:${OWNER}`,
        },
      ],
    ]);
  });

  it('fails the read when the host throws or answers something else', async () => {
    const answers: CourseHooks['authorizeRead'][] = [
      async () => Promise.reject(new Error('host is down')),
      async () => undefined as never,
      async () => ({ allow: 'yes' }) as never,
    ];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const authorizeRead of answers) {
      await configure({ authorizeRead });
      for (const read of [reads.document!, reads.roster!, reads.meta!]) {
        expect((await read(COURSE, OTHER)).status).toBe(500);
      }
      expect((await media(OTHER)).status).toBe(500);
      expect((await assetBytes(OTHER)).status).toBe(500);
    }
  });

  it('without the hook, serves whoever has the link and resolves nobody for its files', async () => {
    for (const [name, read] of Object.entries(reads)) {
      expect([name, (await read(COURSE, READER)).status]).toEqual([name, 200]);
    }
    const file = await media();
    expect([file.status, file.headers.get('set-cookie')]).toEqual([200, null]);
    expect(file.headers.get('cache-control')).toBe('private, max-age=300, must-revalidate');
    expect((await assetBytes(READER)).status).toBe(200);
  });
});
