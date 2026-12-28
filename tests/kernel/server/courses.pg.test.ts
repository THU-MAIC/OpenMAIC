/**
 * The `courses` and `folders` resources over the Runtime's HTTP entry on
 * PostgreSQL: who may list, read and change what, that a key applies its
 * command once, and how a library or a course too large for one answer is read
 * in parts.
 */
import { Value } from 'typebox/value';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { CourseList, CourseScenes, CourseSnapshot, FolderList } from '@/runtime/contract';
import { RuntimeApiError, type RuntimeClient } from '@/runtime/contract/generated/sdk';
import { upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { readResourceRevisions } from '@/lib/persistence/resource-revisions';
import {
  getBackgroundDocumentStore,
  getOwnerScopedDocumentStore,
  withOwnerDocuments,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
import type { PersistenceHooks } from '@/lib/server/persistence-hooks/types';
import type { AppScene } from '@/lib/types/stage';

import { createGenerationRun } from '../../helpers/create-generation-run';
import { bootKernel, type Kernel } from './_kernel';

const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };

let serial = 0;
/** An owner no other test uses. */
const owner = () => `user-${(serial += 1)}`;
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

const quiz = (stageId: string, id: string, order: number, extra: object = {}) =>
  ({
    id,
    stageId,
    type: 'quiz',
    title: `Page ${id}`,
    order,
    content: { type: 'quiz', questions: [] },
    ...extra,
  }) as unknown as AppScene;

describe.skipIf(!process.env.PG_CONTRACT_URL)('courses and folders over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_courses_test');
  });
  afterEach(() => resetPersistenceHooksForTests());
  afterAll(() => kernel?.close());

  function host(hooks: Omit<PersistenceHooks, 'name'>) {
    resetPersistenceHooksForTests();
    configurePersistenceHooks({ name: 'test-host', ...hooks });
  }
  const hostLists = (list: () => string[]) =>
    host({ library: { name: 'shared', list: async () => list() } });

  const create = async (client: RuntimeClient, name = 'Plants') =>
    (await client.createCourse({ idempotencyKey: newKey(), body: { name } })).resource.id;
  const createFolder = async (client: RuntimeClient, name: string) =>
    (await client.createFolder({ idempotencyKey: newKey(), body: { name } })).resource.id;
  const listed = async (client: RuntimeClient) =>
    (await client.listCourses()).courses.map(({ id }) => id);

  /** A course saved the way the editor saves one. */
  async function save(ownerId: string, id: string, scenes: AppScene[]) {
    const store = await getOwnerScopedDocumentStore(ownerId);
    const stage = { id, name: 'Saved', createdAt: 1, updatedAt: 1 };
    await store.saveDocument({ stage, scenes } as never);
    return store;
  }
  const recorded = async (ownerId: string) =>
    (
      await kernel.pool.query(
        `SELECT resource_type, action, idempotency_key FROM runtime_commands
          WHERE owner_id = $1 ORDER BY created_at`,
        [ownerId],
      )
    ).rows;

  it('lists both resources among its features', async () => {
    const { features } = await kernel.local.getCapabilities();
    expect(features).toEqual(expect.arrayContaining(['courses', 'folders']));
  });

  it('creates, renames, files and deletes a course, raising its seq each time', async () => {
    const client = kernel.as(owner());
    const receipt = await client.createCourse({
      idempotencyKey: 'create',
      body: { name: '  Plants ', description: ' Unit 1 ' },
    });
    expect(receipt).toEqual({
      idempotencyKey: 'create',
      duplicate: false,
      resource: { type: 'course', id: expect.stringMatching(/^stage-/) },
      seq: 1,
    });
    const { id } = receipt.resource;
    const snapshot = await client.getCourseSnapshot({ id });
    expect(Value.Check(CourseSnapshot, snapshot)).toBe(true);
    expect(snapshot).toEqual({
      id,
      seq: 1,
      name: 'Plants',
      description: 'Unit 1',
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
      sceneCount: 0,
      owned: true,
      generationComplete: false,
      scenes: [],
    });

    const folderId = await createFolder(client, 'Science');
    const renamed = await client.renameCourse({
      id,
      idempotencyKey: 'rename',
      body: { name: 'Botany' },
    });
    const moved = await client.moveCourse({ id, idempotencyKey: 'move', body: { folderId } });
    expect([renamed.seq, moved.seq]).toEqual([2, 3]);
    const list = await client.listCourses();
    expect(Value.Check(CourseList, list)).toBe(true);
    expect(list).toEqual({
      courses: [expect.objectContaining({ id, name: 'Botany', folderId, seq: 3, owned: true })],
    });
    await client.moveCourse({ id, idempotencyKey: 'unfile', body: { folderId: null } });
    expect((await client.getCourseSnapshot({ id })).folderId).toBeUndefined();

    const deleted = await client.deleteCourse({ id, idempotencyKey: 'delete' });
    expect(deleted.seq).toBeGreaterThan(4);
    expect(await client.listCourses()).toEqual({ courses: [] });
    // The receipt outlives the course; a second deletion does not find it.
    expect(await client.deleteCourse({ id, idempotencyKey: 'delete' })).toEqual({
      ...deleted,
      duplicate: true,
    });
    expect(await refusal(client.deleteCourse({ id, idempotencyKey: newKey() }))).toEqual(NOT_FOUND);
  });

  it('creates, renames and deletes a folder, and keeps the courses in it', async () => {
    const client = kernel.as(owner());
    const created = await client.createFolder({
      idempotencyKey: 'create',
      body: { name: ' Science ' },
    });
    expect(created).toMatchObject({ resource: { type: 'folder' }, seq: 1 });
    const { id } = created.resource;
    const course = await create(client);
    await client.moveCourse({
      id: course,
      idempotencyKey: newKey(),
      body: { folderId: id },
    });
    const renamed = await client.renameFolder({
      id,
      idempotencyKey: newKey(),
      body: { name: 'Biology' },
    });
    expect(renamed.seq).toBe(2);
    const list = await client.listFolders();
    expect(Value.Check(FolderList, list)).toBe(true);
    expect(list.folders).toEqual([
      expect.objectContaining({ id, name: 'Biology', seq: 2, order: 0 }),
    ]);

    const before = (await client.getCourseSnapshot({ id: course })).seq;
    expect((await client.deleteFolder({ id, idempotencyKey: newKey() })).seq).toBe(3);
    expect(await client.listFolders()).toEqual({ folders: [] });
    const after = await client.getCourseSnapshot({ id: course });
    expect(after.folderId).toBeUndefined();
    expect(after.seq).toBeGreaterThan(before);
  });

  describe('the seq of a folder', () => {
    const seqOf = async (ownerId: string, id: string) =>
      (await readResourceRevisions(kernel.pool, ownerId, 'folder')).get(id);
    /** A folder as a release before `resource_revisions` left it. */
    async function older(ownerId: string, id: string, name = id) {
      await kernel.pool.query(
        `INSERT INTO document_folders
           (owner_id, id, name, normalized_name, folder_order, created_at, updated_at)
         VALUES ($1, $2, $3, lower($3), 0, 1, 1)`,
        [ownerId, id, name],
      );
    }

    it('is raised by a command that applies and by an agent, not by a refused one', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const id = await createFolder(client, 'Science');
      expect(await seqOf(ownerId, id)).toBe(1);
      expect((await refusal(createFolder(client, 'science'))).status).toBe(409);
      expect(await seqOf(ownerId, id)).toBe(1);
      await client.renameFolder({ id, idempotencyKey: newKey(), body: { name: 'Biology' } });
      expect(await seqOf(ownerId, id)).toBe(2);
      expect((await client.listFolders()).folders).toMatchObject([{ id, seq: 2 }]);
      await client.deleteFolder({ id, idempotencyKey: newKey() });
      expect(await seqOf(ownerId, id)).toBe(3);
      expect(await refusal(client.deleteFolder({ id, idempotencyKey: newKey() }))).toEqual(
        NOT_FOUND,
      );
      expect(await seqOf(ownerId, id)).toBe(3);

      const agent = await getBackgroundDocumentStore(ownerId);
      await agent.createFolder('folder-agent', 'From an agent');
      expect(await seqOf(ownerId, 'folder-agent')).toBe(1);
      // Finding the folder by its name writes nothing.
      expect(await agent.createFolder('folder-other', 'From an agent')).toMatchObject({
        reused: true,
      });
      expect(await seqOf(ownerId, 'folder-agent')).toBe(1);
      expect(await seqOf(ownerId, 'folder-other')).toBeUndefined();
    });

    it('is raised with the write or not at all', async () => {
      const ownerId = owner();
      const id = await createFolder(kernel.as(ownerId), 'Science');
      const principal: OwnerPrincipal = {
        ownerId,
        kind: 'user',
        roles: new Set(),
        assurance: 'verified',
      };
      for (const write of ['rename', 'delete'] as const) {
        await expect(
          withOwnerDocuments(principal, async (documents) => {
            if (write === 'rename') await documents.renameFolder(id, 'Lost');
            else await documents.deleteFolder(id, 'ungroup');
            throw new Error('rolled back');
          }),
        ).rejects.toThrow('rolled back');
        expect((await kernel.as(ownerId).listFolders()).folders).toMatchObject([
          { id, name: 'Science', seq: 1 },
        ]);
      }
    });

    it('starts at 0 for a folder from before it was counted, which works like any other', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      await older(ownerId, 'old');
      await older(ownerId, 'old-2');
      const list = await client.listFolders();
      expect(Value.Check(FolderList, list)).toBe(true);
      expect(list.folders).toMatchObject([
        { id: 'old', seq: 0 },
        { id: 'old-2', seq: 0 },
      ]);
      const course = await create(client);
      const body = { folderId: 'old' };
      await client.moveCourse({ id: course, idempotencyKey: newKey(), body });
      expect((await client.getCourseSnapshot({ id: course })).folderId).toBe('old');
      const command = { id: 'old', idempotencyKey: 'rename', body: { name: 'New' } };
      expect(await client.renameFolder(command)).toMatchObject({ seq: 1, duplicate: false });
      expect(await client.renameFolder(command)).toMatchObject({ seq: 1, duplicate: true });
      expect(await client.deleteFolder({ id: 'old', idempotencyKey: 'd' })).toMatchObject({
        seq: 2,
      });
      expect(await client.deleteFolder({ id: 'old-2', idempotencyKey: 'd2' })).toMatchObject({
        seq: 1,
      });
      expect(await client.listFolders()).toEqual({ folders: [] });
    });

    it('is raised by a claim, whatever becomes of the folder', async () => {
      const [anonymous, account] = [visitor(), owner()];
      const [from, to] = [kernel.as(anonymous), kernel.as(account)];
      const moved = await createFolder(from, 'Moved');
      const body = { name: 'Moved on' };
      await from.renameFolder({ id: moved, idempotencyKey: newKey(), body });
      const merged = await createFolder(to, 'Shared');
      await createFolder(from, 'shared');
      await older(anonymous, 'uncounted');
      // The account uses this id for another folder: the visitor's gets a fresh one.
      await older(anonymous, 'same-id', 'Theirs');
      await older(account, 'same-id', 'Ours');
      await claimOwner(anonymous, account, { toKind: 'user' });
      const seqs = (await to.listFolders()).folders.map(({ name, seq }) => [name, seq]);
      expect(Object.fromEntries(seqs)).toEqual({
        'Moved on': 3,
        Shared: 2,
        uncounted: 1,
        Theirs: 1,
        Ours: 0,
      });
      expect(await seqOf(account, merged)).toBe(2);
    });
  });

  it('refuses folder names and folders that will not do', async () => {
    const client = kernel.as(owner());
    const id = await createFolder(client, 'Science');
    const other = await createFolder(client, 'Art');
    const course = await create(client);
    const named = (name: string) =>
      refusal(client.createFolder({ idempotencyKey: newKey(), body: { name } }));
    expect(await named('  ')).toEqual({ status: 400, code: 'FOLDER_NAME_EMPTY' });
    expect(await named('科'.repeat(21))).toEqual({ status: 400, code: 'FOLDER_NAME_TOO_LONG' });
    expect(await named('SCIENCE')).toEqual({ status: 409, code: 'FOLDER_NAME_DUPLICATE' });
    expect(await named('nul \u0000')).toEqual({ status: 400, code: 'INVALID_REQUEST' });
    expect(
      await refusal(
        client.renameFolder({ id: other, idempotencyKey: newKey(), body: { name: 'science' } }),
      ),
    ).toEqual({ status: 409, code: 'FOLDER_NAME_DUPLICATE' });
    // Its own name in another case is free.
    await client.renameFolder({ id, idempotencyKey: newKey(), body: { name: 'SCIENCE' } });

    const theirs = await createFolder(kernel.as(owner()), 'Theirs');
    for (const folderId of ['folder-missing', theirs, 'nul \u0000']) {
      expect(
        await refusal(
          client.moveCourse({ id: course, idempotencyKey: newKey(), body: { folderId } }),
        ),
      ).toEqual({ status: 404, code: 'FOLDER_NOT_FOUND' });
      expect(
        await refusal(client.deleteFolder({ id: folderId, idempotencyKey: newKey() })),
      ).toEqual(NOT_FOUND);
    }
    for (let n = 2; n < 50; n += 1) await createFolder(client, `Folder ${n}`);
    expect(await named('One more')).toEqual({ status: 409, code: 'FOLDER_LIMIT_REACHED' });
  });

  describe('who may list, read and change a course', () => {
    /** What `client` gets for a course: whether it is listed, read and changed. */
    async function access(client: RuntimeClient, id: string) {
      const allowed = (call: Promise<unknown>) =>
        call.then(
          () => 'yes',
          (error: RuntimeApiError) => `${error.status} ${error.code}`,
        );
      const command = { id, idempotencyKey: newKey() };
      return {
        list: (await listed(client)).includes(id),
        snapshot: await allowed(client.getCourseSnapshot({ id })),
        scenes: await allowed(client.getCourseScenes({ id, ids: 'p1' })),
        rename: await allowed(client.renameCourse({ ...command, body: { name: 'New' } })),
        move: await allowed(
          client.moveCourse({ ...command, idempotencyKey: newKey(), body: { folderId: null } }),
        ),
        delete: await allowed(client.deleteCourse({ ...command, idempotencyKey: newKey() })),
      };
    }
    const all = (answer: string, list: boolean) => ({
      list,
      snapshot: answer,
      scenes: answer,
      rename: answer,
      move: answer,
      delete: answer,
    });
    const none = all('404 NOT_FOUND', false);
    async function course(ownerId: string) {
      const id = `course-${crypto.randomUUID()}`;
      await save(ownerId, id, [quiz(id, 'p1', 1)]);
      return id;
    }

    it('its owner may do everything, whatever the host lists', async () => {
      const [alone, left, kept] = [owner(), owner(), owner()];
      expect(await access(kernel.as(alone), await course(alone))).toEqual(all('yes', true));
      hostLists(() => []);
      expect(await access(kernel.as(left), await course(left))).toEqual(all('yes', true));
      const id = await course(kept);
      hostLists(() => [id, id]);
      expect(await listed(kernel.as(kept))).toEqual([id]);
      expect(await access(kernel.as(kept), id)).toEqual(all('yes', true));
    });

    it('whom the host lists it to may read it and not change it', async () => {
      const [theirs, reader] = [owner(), owner()];
      const id = await course(theirs);
      const folderId = await createFolder(kernel.as(theirs), 'Private');
      await kernel.as(theirs).moveCourse({ id, idempotencyKey: newKey(), body: { folderId } });
      hostLists(() => [id]);
      const client = kernel.as(reader);
      const { courses } = await client.listCourses();
      expect(courses).toEqual([expect.objectContaining({ id, owned: false })]);
      expect(courses[0]).not.toHaveProperty('folderId');
      expect(await client.getCourseSnapshot({ id })).not.toHaveProperty('folderId');
      expect(await access(client, id)).toEqual({
        ...none,
        list: true,
        snapshot: 'yes',
        scenes: 'yes',
      });
      expect(await recorded(reader)).toEqual([]);
      expect((await kernel.as(theirs).getCourseSnapshot({ id })).name).toBe('Saved');
    });

    it('whoever knows its id may read it, unlisted, as the document route lets them', async () => {
      const [theirs, stranger] = [owner(), owner()];
      const [id, deleted, unowned] = [await course(theirs), await course(theirs), newKey()];
      await kernel.as(theirs).deleteCourse({ id: deleted, idempotencyKey: newKey() });
      // A course without an ownership row is nobody's.
      await kernel.pool.query(
        `INSERT INTO document_stages (id, name, created_at, updated_at, data)
         VALUES ($1, 'Unowned', 1, 1, '{}')`,
        [unowned],
      );
      const client = kernel.as(stranger);
      const reader = { ...none, snapshot: 'yes', scenes: 'yes' };
      expect(await access(client, id)).toEqual(reader);
      const snapshot = await client.getCourseSnapshot({ id });
      expect(snapshot).toMatchObject({ owned: false });
      expect(snapshot).not.toHaveProperty('folderId');
      // What the host lists says nothing about reading.
      hostLists(() => []);
      expect(await access(client, id)).toEqual(reader);
      for (const missing of [deleted, unowned, 'course-missing', 'nul \u0000']) {
        expect(await access(client, missing)).toEqual(none);
      }
      expect(await access(kernel.as(theirs), deleted)).toEqual(none);
      // Listed by the host or not, a deleted or unowned course stays missing.
      hostLists(() => [deleted, unowned, 'course-missing', '..', 'nul \u0000']);
      for (const missing of [deleted, unowned, 'course-missing']) {
        expect(await access(client, missing)).toEqual(none);
      }
      const bodies = await Promise.all(
        [unowned, deleted, 'course-missing'].map(async (missing) =>
          (await kernel.fetch(stranger, `/v1/courses/${missing}/snapshot`)).text(),
        ),
      );
      expect(new Set(bodies).size).toBe(1);
    });
  });

  describe('where a learner left a course', () => {
    const rows = (stageId: string) =>
      kernel.pool
        .query(
          `SELECT s.learner_key, r.scene_id FROM runtime_sessions s
             JOIN runtime_records r ON r.session_id = s.id
            WHERE s.stage_id = $1 AND s.kind = 'playback' ORDER BY 1`,
          [stageId],
        )
        .then((result) => result.rows);
    const at = (sceneId: string, actionIndex = 0) => ({ sceneId, actionIndex });

    it('is one position each, the last saved, and wakes no notification stream', async () => {
      const [author, reader] = [owner(), visitor()];
      const [theirs, client] = [kernel.as(author), kernel.as(reader)];
      const id = await create(theirs);
      const seq = (await theirs.getCourseSnapshot({ id })).seq;
      expect(await client.getCourseProgress({ id })).toEqual({ position: null });
      const before = Date.now();
      const { position } = await client.putCourseProgress({ id, body: at('p2', 3) });
      expect(position).toEqual({ ...at('p2', 3), updatedAt: expect.any(Number) });
      expect(position!.updatedAt).toBeGreaterThanOrEqual(before);
      expect(await client.getCourseProgress({ id })).toEqual({ position });
      expect(await theirs.getCourseProgress({ id })).toEqual({ position: null });
      await Promise.all(
        Array.from({ length: 8 }, (_, n) => client.putCourseProgress({ id, body: at(`t${n}`) })),
      );
      await client.putCourseProgress({ id, body: at('p1') });
      await theirs.putCourseProgress({ id, body: at('p9') });
      expect((await client.getCourseProgress({ id })).position).toMatchObject(at('p1'));
      expect(await rows(id)).toEqual([
        { learner_key: reader, scene_id: 'p1' },
        { learner_key: author, scene_id: 'p9' },
      ]);
      expect((await theirs.getCourseSnapshot({ id })).seq).toBe(seq);
      expect(await recorded(reader)).toEqual([]);
    });

    it('moves with a claim, the newer of two standing until the next one is saved', async () => {
      const [anonymous, account] = [visitor(), owner()];
      const [from, to] = [kernel.as(anonymous), kernel.as(account)];
      const id = await create(kernel.as(owner()));
      await to.putCourseProgress({ id, body: at('account') });
      await from.putCourseProgress({ id, body: at('visitor', 4) });
      await claimOwner(anonymous, account, { toKind: 'user' });
      expect((await to.getCourseProgress({ id })).position).toMatchObject(at('visitor', 4));
      expect(await refusal(from.putCourseProgress({ id, body: at('late') }))).toEqual({
        status: 403,
        code: 'OWNER_RETIRED',
      });
      await to.putCourseProgress({ id, body: at('next') });
      expect(await rows(id)).toEqual([{ learner_key: account, scene_id: 'next' }]);
    });

    it('is refused for a course nobody can open, and for text that cannot be stored', async () => {
      const client = kernel.as(owner());
      const id = await create(client);
      expect(await refusal(client.putCourseProgress({ id, body: at('nul \u0000') }))).toEqual({
        status: 400,
        code: 'INVALID_REQUEST',
      });
      await client.putCourseProgress({ id, body: at('p1') });
      await client.deleteCourse({ id, idempotencyKey: newKey() });
      for (const gone of [id, 'course-missing']) {
        expect(await refusal(client.getCourseProgress({ id: gone }))).toEqual(NOT_FOUND);
        expect(await refusal(client.putCourseProgress({ id: gone, body: at('p1') }))).toEqual(
          NOT_FOUND,
        );
      }
    });
  });

  describe('an idempotency key', () => {
    it('applies ten commands at once only once', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const command = { idempotencyKey: 'same', body: { name: 'Once' } };
      const receipts = await Promise.all(
        Array.from({ length: 10 }, () => client.createCourse(command)),
      );
      expect(new Set(receipts.map(({ resource }) => resource.id)).size).toBe(1);
      expect(receipts.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
      expect(new Set(receipts.map(({ seq }) => seq)).size).toBe(1);
      expect(await listed(client)).toHaveLength(1);
      expect(await recorded(ownerId)).toHaveLength(1);
    });

    it('is refused for another action, resource or content, and free per kind and owner', async () => {
      const client = kernel.as(owner());
      const [id, other] = [await create(client), await create(client)];
      const idempotencyKey = 'taken';
      const first = await client.renameCourse({ id, idempotencyKey, body: { name: 'A' } });
      const reused = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
      for (const call of [
        () => client.renameCourse({ id, idempotencyKey, body: { name: 'B' } }),
        () => client.renameCourse({ id: other, idempotencyKey, body: { name: 'A' } }),
        () => client.moveCourse({ id, idempotencyKey, body: { folderId: null } }),
        () => client.deleteCourse({ id, idempotencyKey }),
        () => client.createCourse({ idempotencyKey, body: { name: 'A' } }),
      ]) {
        expect(await refusal(call())).toEqual(reused);
      }
      // Repeated after the course moved on, it still answers what it did then.
      await client.renameCourse({ id, idempotencyKey: newKey(), body: { name: 'C' } });
      expect(await client.renameCourse({ id, idempotencyKey, body: { name: 'A' } })).toEqual({
        ...first,
        duplicate: true,
      });
      expect((await client.getCourseSnapshot({ id })).name).toBe('C');
      await client.createFolder({ idempotencyKey, body: { name: 'A' } });
      await kernel.as(owner()).createCourse({ idempotencyKey, body: { name: 'A' } });
    });

    it('is not used up by a refused command', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      let allow = false;
      host({
        courses: {
          authorizeCreate: async () =>
            allow ? { allow: true } : { allow: false, message: 'No more courses' },
        },
      });
      const command = { idempotencyKey: 'retry', body: { name: 'Later' } };
      expect(await refusal(client.createCourse(command))).toEqual({
        status: 403,
        code: 'CREATE_REFUSED',
      });
      expect(await recorded(ownerId)).toEqual([]);
      expect(await listed(client)).toEqual([]);
      allow = true;
      expect(await client.createCourse(command)).toMatchObject({ duplicate: false });
      resetPersistenceHooksForTests();

      const id = (await listed(client))[0]!;
      const move = { id, idempotencyKey: 'move', body: { folderId: 'folder-later' } };
      expect(await refusal(client.moveCourse(move))).toEqual({
        status: 404,
        code: 'FOLDER_NOT_FOUND',
      });
      const folderId = await createFolder(client, 'Later');
      expect(await client.moveCourse({ ...move, body: { folderId } })).toMatchObject({
        duplicate: false,
      });
    });

    it('still answers after the owner was claimed, and the retired owner is told to leave', async () => {
      const [anonymous, account] = [visitor(), owner()];
      const client = kernel.as(anonymous);
      const command = { idempotencyKey: 'before', body: { name: 'Before' } };
      const receipt = await client.createCourse(command);
      const folder = await client.createFolder({ idempotencyKey: 'f', body: { name: 'Mine' } });
      await claimOwner(anonymous, account, { toKind: 'user' });

      const signedIn = kernel.as(account);
      expect(await signedIn.createCourse(command)).toEqual({ ...receipt, duplicate: true });
      expect(await listed(signedIn)).toEqual([receipt.resource.id]);
      const [moved] = (await signedIn.listFolders()).folders;
      expect(moved!.id).toBe(folder.resource.id);
      expect(moved!.seq).toBeGreaterThan(folder.seq);

      const response = await kernel.fetch(anonymous, '/v1/courses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'before' },
        body: JSON.stringify(command.body),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'OWNER_RETIRED' } });
      expect(response.headers.getSetCookie()).toEqual([
        expect.stringMatching(/^anonymous_id=;.*Max-Age=0/i),
      ]);
      expect(await refusal(client.deleteFolder({ id: moved!.id, idempotencyKey: 'x' }))).toEqual({
        status: 403,
        code: 'OWNER_RETIRED',
      });
    });
  });

  it('does not rename a course while its generation writes it, and files and deletes it', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const id = await create(client);
    const limits = { maxActiveRunsPerOwner: 5, maxWaitingRunsPerOwner: 5 };
    const run = await createGenerationRun(ownerId, { requirement: 'Teach' } as never, limits);
    await kernel.pool.query(
      `UPDATE generation_runs SET stage_id = $2, state = 'generating' WHERE id = $1`,
      [run.id, id],
    );
    expect(
      await refusal(client.renameCourse({ id, idempotencyKey: 'n', body: { name: 'New' } })),
    ).toEqual({ status: 409, code: 'COURSE_GENERATING' });
    const folderId = await createFolder(client, 'Science');
    await client.moveCourse({ id, idempotencyKey: newKey(), body: { folderId } });
    await client.deleteCourse({ id, idempotencyKey: newKey() });
    expect((await client.getGenerationSnapshot({ id: run.id })).state).toBe('ended');
  });

  it('keeps a course out of a folder that is deleted at the same time', async () => {
    const client = kernel.as(owner());
    const course = await create(client);
    for (let round = 0; round < 10; round += 1) {
      const folderId = await createFolder(client, `Round ${round}`);
      await Promise.allSettled([
        client.moveCourse({ id: course, idempotencyKey: newKey(), body: { folderId } }),
        client.deleteFolder({ id: folderId, idempotencyKey: newKey() }),
      ]);
      expect(await client.getCourseSnapshot({ id: course })).not.toHaveProperty('folderId');
    }
  });

  describe('a library of 1200 courses', () => {
    async function pages(client: RuntimeClient, limit?: number) {
      const ids: string[] = [];
      let cursor: string | undefined;
      let count = 0;
      do {
        const page = await client.listCourses({ limit, cursor });
        ids.push(...page.courses.map(({ id }) => id));
        cursor = page.nextCursor;
        count += 1;
      } while (cursor !== undefined);
      return { ids, count };
    }

    it('is read in pages without a course twice or missing', async () => {
      const [ownerId, theirs] = [owner(), owner()];
      // Seven at a time share `updated_at`; every tenth is another owner's.
      await kernel.pool.query(
        `INSERT INTO document_stages (id, name, created_at, updated_at, data)
         SELECT 'many-' || n, 'Course ' || n, 1, 1000 + n / 7 + 0.5, '{}' FROM generate_series(1, 1200) n`,
      );
      await kernel.pool.query(
        `INSERT INTO stage_meta (stage_id, owner_id)
         SELECT 'many-' || n, CASE WHEN n % 10 = 0 THEN $2 ELSE $1 END FROM generate_series(1, 1200) n`,
        [ownerId, theirs],
      );
      const added = Array.from({ length: 120 }, (_, n) => `many-${(n + 1) * 10}`);
      hostLists(() => added);
      const client = kernel.as(ownerId);
      const all = Array.from({ length: 1200 }, (_, n) => n + 1);
      const position = (n: number) => Math.floor(n / 7);
      const expected = all
        .sort((a, b) => position(b) - position(a) || (`many-${a}` < `many-${b}` ? -1 : 1))
        .map((n) => `many-${n}`);
      expect(await pages(client)).toEqual({ ids: expected, count: 12 });
      expect(await pages(client, 500)).toEqual({ ids: expected, count: 3 });
      expect((await pages(client, 7)).ids).toEqual(expected);
    });

    it('refuses a page size or a cursor that will not do', async () => {
      const ownerId = owner();
      const status = async (query: string) => {
        const response = await kernel.fetch(ownerId, `/v1/courses${query}`);
        return [response.status, ((await response.json()) as { error?: unknown }).error ?? null];
      };
      const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      for (const query of [
        '?limit=0',
        '?limit=501',
        '?limit=1.5',
        '?limit=',
        '?limit=-1',
        '?limit=1&limit=2',
        '?cursor=nonsense',
        `?cursor=${encoded(['1', 'a'])}`,
        `?cursor=${encoded([1, 'nul \u0000'])}`,
      ]) {
        expect(await status(query), query).toEqual([
          400,
          { code: 'INVALID_REQUEST', message: expect.any(String) },
        ]);
      }
      expect(await status('?limit=500&unknown=1')).toEqual([200, null]);
    });
  });

  it('serves courses, folders and pages with ids of any length and letters', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const id = `course ${'长'.repeat(300)}/a?b#c%2F`;
    const page = `page,1%/${'x'.repeat(300)}`;
    await save(ownerId, id, [quiz(id, page, 1), quiz(id, 'plain', 2)]);
    const second = await create(client);
    await kernel.pool.query('UPDATE document_stages SET updated_at = 5 WHERE id = $1', [second]);
    const folderId = `folder-${'y'.repeat(300)}`;
    await (await getOwnerScopedDocumentStore(ownerId)).createFolder(folderId, 'Long');

    // The long id is also the one a cursor holds.
    const first = await client.listCourses({ limit: 1 });
    const rest = await client.listCourses({ limit: 1, cursor: first.nextCursor });
    expect([...first.courses, ...rest.courses].map((course) => course.id)).toEqual([second, id]);
    const fromLong = Buffer.from(JSON.stringify([5, id])).toString('base64url');
    expect((await client.listCourses({ cursor: fromLong })).courses).toHaveLength(2);

    const receipt = await client.moveCourse({ id, idempotencyKey: 'm', body: { folderId } });
    expect(receipt.resource.id).toBe(id);
    const snapshot = await client.getCourseSnapshot({ id });
    expect(snapshot).toMatchObject({ id, folderId, scenes: [{ id: page }, { id: 'plain' }] });
    const ids = [page, 'plain'].map(encodeURIComponent).join(',');
    const { scenes } = await client.getCourseScenes({ id, ids });
    expect(scenes.map((scene) => scene.id)).toEqual([page, 'plain']);
    await client.deleteFolder({ id: folderId, idempotencyKey: newKey() });
    await client.deleteCourse({ id, idempotencyKey: newKey() });
  });

  describe('the pages of a course', () => {
    const read = (client: RuntimeClient, id: string, ...ids: string[]) =>
      client.getCourseScenes({ id, ids: ids.join(',') });

    it('shares the project design without embedded work on document, scene and Runtime reads', async () => {
      const [author, reader] = [owner(), visitor()];
      const id = newKey();
      const legacy = { ...structuredClone(legacyPBLSceneFixture), stageId: id };
      if (legacy.type !== 'pbl' || !legacy.content.projectConfig) throw new Error('fixture');
      const projectV2 = upgradeLegacyPBLConfigToProjectV2(legacy.content.projectConfig);
      projectV2.submissions.push({
        id: 'sub',
        microtaskId: 'legacy_mt_issue-1',
        kind: 'text',
        content: 'Private answer',
        createdAt: projectV2.createdAt,
      });
      projectV2.evaluations.push({
        id: 'eval',
        kind: 'task',
        feedback: 'Private review',
        strengths: [],
        improvements: [],
        createdAt: projectV2.createdAt,
      });
      const hybrid = {
        ...legacy,
        id: 'hybrid',
        order: 1,
        content: { ...legacy.content, projectV2 },
      };
      const owned = await save(author, id, [legacy, hybrid]);
      const original = await owned.loadDocument(id);
      expect(original?.scenes[0]).toHaveProperty('content.projectConfig.chat.messages.1');
      expect(original?.scenes[1]).toHaveProperty(
        'content.projectV2.submissions.0.content',
        'Private answer',
      );
      const guest = await getOwnerScopedDocumentStore(reader);
      const document = await guest.loadDocument(id);
      const single = await guest.getScene(id, hybrid.id);
      const batch = await read(kernel.as(reader), id, legacy.id, hybrid.id);
      expect(document?.scenes).toHaveLength(2);
      expect(batch.scenes).toHaveLength(2);
      for (const page of [
        ...document!.scenes,
        single,
        ...batch.scenes.map((entry) => entry.content),
      ]) {
        expect(page).toMatchObject({
          content: {
            projectV2: {
              title: projectV2.title,
              uiPhase: 'hero',
              submissions: [],
              evaluations: [],
              threads: [{ messages: [] }],
            },
          },
        });
        expect(page).not.toHaveProperty('content.projectConfig');
      }
      // No projection changes what the author can recover.
      expect(await owned.loadDocument(id)).toEqual(original);
      expect((await read(kernel.as(author), id, hybrid.id)).scenes[0]?.content).toEqual(
        original!.scenes[1],
      );
    });

    it('are named by the snapshot with a seq that only their own changes raise', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const id = `course-${crypto.randomUUID()}`;
      const store = await save(ownerId, id, [quiz(id, 'b', 2), quiz(id, 'a', 1)]);
      const before = await client.getCourseSnapshot({ id });
      expect(before.scenes).toEqual([
        { id: 'a', order: 1, seq: 1, title: 'Page a', type: 'quiz' },
        { id: 'b', order: 2, seq: 1, title: 'Page b', type: 'quiz' },
      ]);
      await store.putScene(id, quiz(id, 'b', 2, { title: 'Changed' }));
      const after = await client.getCourseSnapshot({ id });
      expect(after.seq).toBeGreaterThan(before.seq);
      expect(after.scenes.map(({ seq }) => seq)).toEqual([1, 2]);
      const answer = await read(client, id, 'b', 'missing', 'a', 'b');
      expect(Value.Check(CourseScenes, answer)).toBe(true);
      expect(answer).toEqual({
        scenes: [
          { id: 'b', seq: 2, content: quiz(id, 'b', 2, { title: 'Changed' }) },
          { id: 'a', seq: 1, content: quiz(id, 'a', 1) },
        ],
        remaining: [],
      });
      expect(await read(client, id, 'missing')).toEqual({ scenes: [], remaining: [] });
      for (const query of ['', '?ids=', '?ids=%25zz', '?ids=a&ids=b']) {
        const response = await kernel.fetch(ownerId, `/v1/courses/${id}/scenes${query}`);
        expect(response.status, query).toBe(400);
      }
    });

    it('are sanitized, and migrated from an older format', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const id = `course-${crypto.randomUUID()}`;
      await save(ownerId, id, [quiz(id, 'a', 1)]);
      // As a release before both would have stored it.
      const line = { id: 'l', type: 'line', left: 0, top: 0, width: 2, start: [0, 0], end: [1, 1] };
      const text = {
        id: 't',
        type: 'text',
        content: '<p onclick="steal()">Hi<script>steal()</script></p>',
      };
      const content = {
        type: 'slide',
        canvas: { id: 'c', elements: [{ ...line, rotate: 3, height: 4 }, text] },
      };
      await kernel.pool.query(
        `INSERT INTO document_scenes (stage_id, id, scene_order, data) VALUES ($1, 'old', 2, $2)`,
        [id, JSON.stringify(quiz(id, 'old', 2, { type: 'slide', content }))],
      );
      const elements = async () => {
        const { scenes } = await read(client, id, 'old');
        const scene = scenes[0]!.content as { content: { canvas: { elements: object[] } } };
        return scene.content.canvas.elements;
      };
      expect(JSON.stringify((await elements())[1])).not.toMatch(/script|onclick|steal/);
      expect((await elements())[0]).toHaveProperty('rotate');
      await kernel.pool.query(
        `UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`,
        [id],
      );
      const [migrated, sanitized] = await elements();
      expect(migrated).toEqual(line);
      expect(JSON.stringify(sanitized)).not.toMatch(/script|onclick|steal/);
    });

    it('come in several answers when they are large, and not at all when they are too large', async () => {
      const ownerId = owner();
      const client = kernel.as(ownerId);
      const id = `course-${crypto.randomUUID()}`;
      await save(ownerId, id, []);
      const megabytes = async (page: string, size: number) =>
        kernel.pool.query(
          `INSERT INTO document_scenes (stage_id, id, scene_order, data)
           VALUES ($1, $2, 1, jsonb_build_object('id', $2::text, 'pad', repeat('x', $3::int)))`,
          [id, page, size * 1024 * 1024],
        );
      for (const page of ['p1', 'p2', 'p3']) await megabytes(page, 3);
      await megabytes('p10', 10);
      const answered = async (...ids: string[]) => {
        const { scenes, remaining } = await read(client, id, ...ids);
        return [scenes.map((scene) => scene.id), remaining];
      };
      expect(await answered('p1', 'p2', 'p3', 'p10')).toEqual([
        ['p1', 'p2'],
        ['p3', 'p10'],
      ]);
      expect(await answered('p3', 'p10')).toEqual([['p3'], ['p10']]);
      expect(await answered('p10', 'p1')).toEqual([['p10'], ['p1']]);

      await megabytes('huge', 65);
      const tooLarge = { status: 413, code: 'COURSE_TOO_LARGE' };
      expect(await answered('p1', 'huge')).toEqual([['p1'], ['huge']]);
      expect(await refusal(read(client, id, 'huge'))).toEqual(tooLarge);
      // An older format is migrated whole, so the whole course counts.
      await kernel.pool.query(
        `UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`,
        [id],
      );
      expect(await refusal(read(client, id, 'p1'))).toEqual(tooLarge);
      expect((await client.getCourseSnapshot({ id })).scenes).toHaveLength(5);
    });
  });

  it('refuses text that cannot be stored and bodies outside the schema', async () => {
    const client = kernel.as(owner());
    const id = await create(client);
    const invalid = { status: 400, code: 'INVALID_REQUEST' };
    for (const name of ['', '   ', 'x'.repeat(121), 'nul \u0000', '\ud800']) {
      const command = { idempotencyKey: newKey(), body: { name } };
      expect(await refusal(client.createCourse(command))).toEqual(invalid);
      expect(await refusal(client.renameCourse({ ...command, id }))).toEqual(invalid);
    }
    await client.renameCourse({ id, idempotencyKey: newKey(), body: { name: 'x'.repeat(120) } });
  });

  it('does not rename a course a newer release wrote', async () => {
    const client = kernel.as(owner());
    const id = await create(client);
    await kernel.pool.query(
      `UPDATE document_stages SET data = data || '{"dslVersion":"99.0.0"}' WHERE id = $1`,
      [id],
    );
    expect(
      await refusal(client.renameCourse({ id, idempotencyKey: 'n', body: { name: 'New' } })),
    ).toEqual({ status: 409, code: 'COURSE_VERSION_UNSUPPORTED' });
  });
});
