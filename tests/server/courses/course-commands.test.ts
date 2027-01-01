import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import type { Queryable } from '@openmaic/storage/document/pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { LibraryProvider } from '@/lib/server/persistence-hooks/types';

/**
 * The course and folder commands and the course read rule, on the real
 * owner-bound store and an in-memory PostgreSQL.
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

function principal(name: string): OwnerPrincipal {
  return { ownerId: `user:${name}`, kind: 'user', roles: new Set(), assurance: 'verified' };
}
const ALICE = principal('alice');
const BOB = principal('bob');

describe('course commands and access', () => {
  let pool: PGlitePool;
  let db: Queryable;
  let commands: typeof import('@/lib/server/courses/keyed-commands');
  let access: typeof import('@/lib/server/courses/access');

  const resetHooks = async () =>
    (await import('@/lib/server/persistence-hooks/registry')).resetPersistenceHooksForTests();

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', `postgres://course-commands-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    await resetHooks();
    const lite = new PGlite();
    await lite.waitReady;
    pool = new PGlitePool(lite);
    db = pool as unknown as Queryable;
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    commands = await import('@/lib/server/courses/keyed-commands');
    access = await import('@/lib/server/courses/access');
  });

  afterEach(async () => {
    await resetHooks();
    await pool.end();
    vi.unstubAllEnvs();
  });

  const notFound = { name: 'DocumentNotFoundError' };
  const folderNotFound = { name: 'FolderNotFoundError' };
  const key = () => randomUUID();
  const createCourse = async (owner: OwnerPrincipal, name: string) =>
    (await commands.createCourseOnce(owner, key(), { name })).id;
  const createFolder = async (owner: OwnerPrincipal, name: string) =>
    (await commands.createFolderOnce(owner, key(), name)).id;

  it('creates, renames, files and deletes the owner’s own course', async () => {
    const { id } = await commands.createCourseOnce(ALICE, key(), {
      name: 'Plants',
      description: 'Unit 1',
    });
    await expect(access.listReadableCourses(db, ALICE, { limit: 100 })).resolves.toMatchObject([
      { id, name: 'Plants', description: 'Unit 1', sceneCount: 0 },
    ]);
    await commands.renameCourseOnce(ALICE, key(), id, 'Botany');
    const folder = await createFolder(ALICE, 'Science');
    await commands.moveCourseOnce(ALICE, key(), id, folder);
    await expect(access.listReadableCourses(db, ALICE, { limit: 100 })).resolves.toMatchObject([
      { id, name: 'Botany', folderId: folder },
    ]);

    await commands.deleteCourseOnce(ALICE, key(), id);
    await expect(access.listReadableCourses(db, ALICE, { limit: 100 })).resolves.toEqual([]);
    await expect(commands.moveCourseOnce(ALICE, key(), id, folder)).rejects.toMatchObject(notFound);
    await expect(commands.renameCourseOnce(ALICE, key(), id, 'Again')).rejects.toMatchObject(
      notFound,
    );
  });

  it('refuses another owner’s course as a missing one', async () => {
    const id = await createCourse(ALICE, 'Plants');
    const folder = await createFolder(BOB, 'Mine');
    for (const target of [id, 'stage-missing']) {
      for (const refused of [
        commands.renameCourseOnce(BOB, key(), target, 'Taken'),
        commands.deleteCourseOnce(BOB, key(), target),
        commands.moveCourseOnce(BOB, key(), target, folder),
      ]) {
        await expect(refused).rejects.toMatchObject(notFound);
      }
    }
    await expect(access.listReadableCourses(db, ALICE, { limit: 100 })).resolves.toMatchObject([
      { id, name: 'Plants' },
    ]);
  });

  it('keeps folder names unique and unfiles the courses of a deleted folder', async () => {
    const science = await createFolder(ALICE, 'Science');
    const art = await createFolder(ALICE, 'Art');
    const duplicate = { name: 'FolderNameError', kind: 'duplicate' };
    await expect(createFolder(ALICE, 'science')).rejects.toMatchObject(duplicate);
    await expect(commands.renameFolderOnce(ALICE, key(), art, 'SCIENCE')).rejects.toMatchObject(
      duplicate,
    );
    await expect(commands.renameFolderOnce(ALICE, key(), art, 'ART')).resolves.toMatchObject({
      id: art,
    });
    await expect(commands.renameFolderOnce(BOB, key(), art, 'Taken')).rejects.toMatchObject(
      folderNotFound,
    );

    const id = await createCourse(ALICE, 'Plants');
    await commands.moveCourseOnce(ALICE, key(), id, science);
    await expect(commands.deleteFolderOnce(BOB, key(), science)).rejects.toMatchObject(
      folderNotFound,
    );
    await commands.deleteFolderOnce(ALICE, key(), science);
    const [course] = await access.listReadableCourses(db, ALICE, { limit: 100 });
    expect(course).toMatchObject({ id });
    expect(course).not.toHaveProperty('folderId');
    expect((await pool.query('SELECT name FROM document_folders')).rows).toEqual([{ name: 'ART' }]);
  });

  it('commits several operations of one write together or not at all', async () => {
    const { withOwnerDocuments } =
      await import('@/lib/server/agent-runtime/owner-scoped-documents');
    const id = await createCourse(ALICE, 'Plants');
    await expect(
      withOwnerDocuments(ALICE, async (documents) => {
        await documents.createFolder('folder-1', 'Science');
        await documents.setStageFolder(id, 'folder-1');
        await documents.renameStage(id, { name: 'Botany' });
        await documents.deleteDocument('stage-missing');
      }),
    ).rejects.toMatchObject({
      name: expect.stringMatching(/DocumentNotFoundError|StageAccessError/),
    });
    const [course] = await access.listReadableCourses(db, ALICE, { limit: 100 });
    expect(course).toMatchObject({ id, name: 'Plants' });
    expect(course).not.toHaveProperty('folderId');
    expect((await pool.query('SELECT 1 FROM document_folders')).rows).toEqual([]);
  });

  describe('who may list and read a course', () => {
    let aliceCourse: string;
    let bobCourse: string;
    let bobPrivate: string;
    let bobDeleted: string;

    beforeEach(async () => {
      aliceCourse = await createCourse(ALICE, 'Alice');
      bobCourse = await createCourse(BOB, 'Bob');
      bobPrivate = await createCourse(BOB, 'Private');
      bobDeleted = await createCourse(BOB, 'Deleted');
      await commands.deleteCourseOnce(BOB, key(), bobDeleted);
      await resetHooks();
    });

    async function provide(list: LibraryProvider['list']) {
      const { configurePersistenceHooks } = await import('@/lib/server/persistence-hooks');
      configurePersistenceHooks({ name: 'test-host', library: { name: 'saved', list } });
    }
    const listed = async () =>
      (await access.listReadableCourses(db, ALICE, { limit: 100 })).map(({ id }) => id).sort();

    it('lists it to its owner alone, and lets whoever knows the id read it', async () => {
      await expect(listed()).resolves.toEqual([aliceCourse]);
      await expect(access.authorizeCourseRead(db, ALICE, aliceCourse)).resolves.toEqual({
        owned: true,
      });
      await expect(access.authorizeCourseRead(db, ALICE, bobCourse)).resolves.toEqual({
        owned: false,
      });
      await expect(
        commands.renameCourseOnce(ALICE, key(), bobCourse, 'Taken'),
      ).rejects.toMatchObject(notFound);
      for (const id of [bobDeleted, 'stage-missing', '', 'stage-\u0000']) {
        await expect(access.authorizeCourseRead(db, ALICE, id)).rejects.toMatchObject({
          name: 'DocumentNotFoundError',
        });
      }
      await expect(access.authorizeCourseRead(db, BOB, bobDeleted)).rejects.toMatchObject({
        name: 'DocumentNotFoundError',
      });
    });

    it('lists what the host adds, which decides nothing about reading or changing it', async () => {
      await provide(async () => [bobCourse, bobDeleted, 'stage-missing', bobCourse]);
      await expect(listed()).resolves.toEqual([aliceCourse, bobCourse].sort());
      for (const id of [bobCourse, bobPrivate]) {
        await expect(access.authorizeCourseRead(db, ALICE, id)).resolves.toEqual({ owned: false });
      }
      for (const id of [bobDeleted, 'stage-missing']) {
        await expect(access.authorizeCourseRead(db, ALICE, id)).rejects.toMatchObject({
          name: 'DocumentNotFoundError',
        });
      }
      await expect(
        commands.renameCourseOnce(ALICE, key(), bobCourse, 'Taken'),
      ).rejects.toMatchObject(notFound);
    });

    it('never hides an owner’s course the host leaves out', async () => {
      const list = vi.fn<LibraryProvider['list']>(async ({ ownedStageIds }) => {
        expect(await ownedStageIds()).toEqual([aliceCourse]);
        return [];
      });
      await provide(list);
      await expect(listed()).resolves.toEqual([aliceCourse]);
      list.mockClear();
      await expect(access.authorizeCourseRead(db, ALICE, aliceCourse)).resolves.toEqual({
        owned: true,
      });
      // The host is asked what to list, not who may read.
      expect(list).not.toHaveBeenCalled();
    });
  });
});
