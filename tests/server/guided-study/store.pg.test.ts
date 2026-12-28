import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { handlePersistenceRequest } from '@/app/api/persistence/[...path]/route';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import type { AppScene } from '@/lib/types/stage';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import {
  normalizeProjectRuntime,
  resetProjectProgress,
} from '@/lib/pbl/v2/operations/kernel/progress';
import { synchronizePBLProjectRuntime } from '@/lib/pbl/v2/runtime/hydration';
import { explicitAssessment } from '@/lib/pbl/v2/operations/kernel/proficiency';
import { extractLearnerState, stripToDesignTemplate } from '@/lib/pbl/v2/runtime/learner-state';
import {
  enrichPBLRuntimeEvent,
  pblSnapshotRecordPayload,
} from '@/lib/pbl/v2/runtime/record-payloads';
import { GUIDED_KIND, GUIDED_PREFIX } from '@/lib/persistence/guided-study-log';
import { omitUndefinedObjectMembers } from '@/lib/persistence/plain-json';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { runOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { acceptCommandIn } from '@/lib/persistence/runtime-commands';
import {
  getServerPersistenceProvider,
  type ServerPersistenceProvider,
} from '@/lib/persistence/server-provider';
import {
  getGuidedRevision,
  getGuidedStudy,
  GuidedStudyConflict,
  GuidedHistoryConflict,
  isGuidedScene,
  listPendingGuidedStudies,
  openGuidedStudyIn,
  previewGuidedStudy,
  saveGuidedStudyIn,
} from '@/lib/server/guided-study/store';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { courseDocument } from '@/tests/persistence/_stage-meta-tenancy-scenarios';

const connectionString = process.env.PG_CONTRACT_URL;
const schema = 'guided_' + randomUUID().replaceAll('-', '');
const iso = new Date().toISOString();

function lesson() {
  const content = legacyPBLSceneFixture.content;
  if (content.type !== 'pbl') throw new Error();
  const source = resolvePBLContent(content);
  if (source.kind !== 'legacy') throw new Error();
  return upgradeLegacyPBLConfigToProjectV2(source.projectConfig);
}

describe.skipIf(!connectionString)('guided study handoff on PostgreSQL', () => {
  let admin: Pool;
  let db: Pool;
  let provider: ServerPersistenceProvider;
  let documents: ReturnType<typeof createOwnerBoundDocumentStore<AppScene>>;
  let owner: string;
  let course: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = new Pool({ connectionString, options: `-c search_path=${schema}` });
    const url = new URL(connectionString!);
    url.searchParams.set('application_name', schema);
    vi.stubEnv('DATABASE_URL', url.href);
    for (const name of [
      'ASSET_S3_BUCKET',
      'PERSISTENCE_SHARED_OWNER_ID',
      'OWNER_SINGLE_USER',
      'OWNER_SINGLE_USER_ID',
      'OWNER_CLAIM_TRIGGER',
    ])
      vi.stubEnv(name, '');
    provider = await getServerPersistenceProvider(url.href, () => db);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  beforeEach(async () => {
    course = randomUUID();
    owner = 'anon:' + randomUUID();
    const scene = { ...legacyPBLSceneFixture, stageId: course };
    if (scene.type !== 'pbl') throw new Error('expected a legacy project');
    const projectV2 = omitUndefinedObjectMembers(stripToDesignTemplate(lesson()));
    documents = createOwnerBoundDocumentStore<AppScene>({
      ownerId: owner,
      pool: db,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
      createHooks: { name: 'none' },
    });
    await documents.saveDocument({
      ...courseDocument(course),
      scenes: [
        { ...scene, id: 'first' },
        { ...scene, id: 'second', order: 1, content: { type: 'pbl', projectV2 } },
      ],
    });
  });

  function run<T>(body: (tx: OwnerTransaction) => Promise<T>, ownerId = owner) {
    return runOwnerTransaction(db, { source: 'background', ownerId }, body);
  }
  async function open(scene = 'first', ownerId = owner) {
    const result = await run((tx) => openGuidedStudyIn(tx, course, scene), ownerId);
    if (!result) throw new Error('expected a guided study');
    return result;
  }
  const session = (id = randomUUID() as string, kind = 'pbl') => ({
    id,
    kind,
    learnerKey: owner,
    stageId: course,
    status: 'active' as const,
    createdAt: iso,
    updatedAt: iso,
  });
  const previous = (sessionId: string) => ({
    id: randomUUID(),
    sessionId,
    sceneId: 'second',
    createdAt: iso,
    payload: pblSnapshotRecordPayload({
      epoch: 0,
      learnerState: extractLearnerState(lesson()),
      anchor: {},
      reason: 'write_cutover',
    }),
  });
  function http(path: string, method = 'GET', body?: unknown) {
    return handlePersistenceRequest(
      new Request('http://localhost/api/persistence/runtime/' + path, {
        method,
        headers: {
          cookie: 'anonymous_id=' + owner.slice(5),
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify(body),
      }),
      { poolFactory: () => db },
    );
  }

  function browserSave(learnerKey: string, project = stripToDesignTemplate(lesson())) {
    return synchronizePBLProjectRuntime({
      stageId: course,
      sceneId: 'second',
      project,
      learnerKey,
      store: provider.runtimeStore,
      kv: {
        get: async () => null,
        set: async () => {},
        remove: async () => {},
        keys: async () => [],
      },
    });
  }

  it.each([
    ['editor', 'same task ID'],
    ['editor', 'new task ID'],
    ['agent', 'same task ID'],
    ['agent', 'new task ID'],
    ['editor', 'cover only'],
  ])('keeps browser work with its original design on %s rewrite (%s)', async (route, mode) => {
    // The browser saved work in a separate log. The page contains only the design.
    const original = lesson();
    const task = original.milestones[0].microtasks[0];
    original.submissions.push({
      id: 'work',
      microtaskId: task.id,
      kind: 'text',
      content: 'My measurements',
      createdAt: original.createdAt,
    });
    const cover = mode === 'cover only';
    await browserSave(owner, cover ? stripToDesignTemplate(original) : original);
    const reader = 'user:' + randomUUID();
    if (cover) {
      await browserSave(reader, original);
      await open('second', reader);
    }
    const page = await documents.getScene(course, 'second');
    if (page?.type !== 'pbl' || !page.content.projectV2) throw new Error('fixture');
    expect(page.content.projectV2.submissions).toEqual([]);
    const replacement = page.content.projectV2.milestones[0].microtasks[0];
    replacement.title = 'Write a proposal';
    if (mode !== 'same task ID') replacement.id = 'new-task';
    if (route === 'editor') {
      await documents.editDocument(course, { scenes: [{ scene: page }], removed: [], moved: [] });
    } else {
      await documents.mutateScene(course, 'second', () => page);
    }
    const card = await previewGuidedStudy(db, owner, owner, course, 'second');
    if (cover) {
      expect(card?.id).toBeNull();
      expect(card?.project.milestones[0].microtasks[0].title).toBe(replacement.title);
      const other = await open('second', reader);
      expect(other.project.milestones[0].microtasks[0].title).toBe(task.title);
      expect(other.project.submissions).toEqual(original.submissions);
      return;
    }
    const resumed = await open('second');
    expect(resumed.project.milestones[0].microtasks[0].title).toBe(task.title);
    expect(resumed.project.submissions).toEqual(original.submissions);
    expect(resumed.project.threads[0].messages).toHaveLength(2);
    expect(resumed.id).toBe(card?.id);
    const visitor = await open('second', reader);
    expect(visitor.project.milestones[0].microtasks[0].title).toBe(replacement.title);
    expect(visitor.project.submissions).toEqual([]);
  });

  it('lets the author and a reader follow edits after only an automatic browser visit', async () => {
    const page = await documents.getScene(course, 'second');
    if (page?.type !== 'pbl' || !page.content.projectV2) throw new Error('fixture');
    const opened = structuredClone(page.content.projectV2);
    normalizeProjectRuntime(opened);
    const payload = enrichPBLRuntimeEvent(opened, opened.runtimeEvents![0]);
    const visits = [session(), { ...session(), learnerKey: 'user:' + randomUUID() }];
    for (const visit of visits) {
      await provider.runtimeStore.createSession(visit);
      await provider.runtimeStore.appendRecord({ ...previous(visit.id), payload });
    }

    page.content.projectV2.milestones[0].microtasks[0].id = 'replacement';
    await documents.mutateScene(course, 'second', () => page);
    for (const { id, learnerKey } of visits) {
      const card = await previewGuidedStudy(db, learnerKey, owner, course, 'second');
      expect(card?.id).toBeNull();
      expect(card?.project.milestones[0].microtasks[0].id).toBe('replacement');
      const study = await open('second', learnerKey);
      expect(study.project.milestones[0].microtasks[0].id).toBe('replacement');
      expect((await open('second', learnerKey)).id).toBe(study.id);
      expect(await provider.runtimeStore.listRecords(id)).toMatchObject([{ payload }]);
    }
  });

  it.each(['save', 'cover', 'save then cover'])(
    'keeps real work over a claimed browser %s, including on later reads',
    async (mode) => {
      const account = 'user:' + randomUUID();
      const cover = stripToDesignTemplate(lesson());
      if (mode !== 'cover') await browserSave(owner, cover);
      if (mode !== 'save') {
        normalizeProjectRuntime(cover);
        await browserSave(owner, cover);
      }
      await browserSave(account, lesson());
      await claimOwner(owner, account, { provider });
      const preview = () => previewGuidedStudy(db, account, account, course, 'second');
      const card = await preview();
      expect(card?.id).toBeNull();
      expect(card?.project.threads[0].messages).toHaveLength(2);
      await open('first', account);
      const study = await open('second', account);
      expect(study.project.threads[0].messages).toHaveLength(2);
      const saved = await run(
        (tx) => saveGuidedStudyIn(tx, { ...study, work: { status: 'pending' } }),
        account,
      );
      expect(await getGuidedRevision(db, account, study.id)).toBe(saved.seq);
      expect((await preview())?.id).toBe(study.id);
      expect((await open('second', account)).id).toBe(study.id);
      expect(await listPendingGuidedStudies(db, 10)).toContainEqual({
        ownerId: account,
        id: study.id,
      });
      expect(
        (await provider.runtimeStore.listSessions(course, account)).filter((s) => s.kind === 'pbl'),
      ).toHaveLength(2);
    },
  );

  it.each(['automatic save', 'cover', 'work'])(
    'rechecks the old %s after a task replacement without losing the other page',
    async (mode) => {
      const old = mode === 'work' ? lesson() : stripToDesignTemplate(lesson());
      old.milestones[0].microtasks[0].id = 'previous-task';
      if (mode === 'cover') normalizeProjectRuntime(old);
      await browserSave(owner, old);
      if (mode === 'work') {
        await expect(open()).rejects.toThrow(GuidedHistoryConflict);
        return;
      }
      // The first page has embedded work. The second should stay unbound.
      expect((await open()).project.threads[0].messages).toHaveLength(2);
      const sessions = await provider.runtimeStore.listSessions(course, owner);
      expect(sessions.filter((s) => s.kind === GUIDED_KIND)).toHaveLength(1);
      const current = await open('second');
      expect(current.project.milestones[0].microtasks[0].id).toBe(
        lesson().milestones[0].microtasks[0].id,
      );
      expect((await open('second')).id).toBe(current.id);
    },
  );

  it('keeps pending work writable after claiming an account with an older cover', async () => {
    const account = 'user:' + randomUUID();
    const old = stripToDesignTemplate(lesson());
    old.milestones.pop();
    normalizeProjectRuntime(old);
    await browserSave(account, old);
    const study = await open('second');
    const pending = await run((tx) =>
      saveGuidedStudyIn(tx, { ...study, work: { status: 'pending' } }),
    );
    await claimOwner(owner, account, { provider });
    expect(await listPendingGuidedStudies(db, 10)).toContainEqual({
      ownerId: account,
      id: study.id,
    });
    expect(await getGuidedRevision(db, account, study.id)).toBe(pending.seq);
    const done = await run(
      (tx) => saveGuidedStudyIn(tx, { ...pending, project: lesson(), work: undefined }),
      account,
    );
    expect((await open('second', account)).seq).toBe(done.seq);
  });

  it('accepts work after the same browser revisits a replacement task', async () => {
    const old = stripToDesignTemplate(lesson());
    old.milestones[0].microtasks[0].id = 'previous-task';
    normalizeProjectRuntime(old);
    await browserSave(owner, old);
    const current = stripToDesignTemplate(lesson());
    normalizeProjectRuntime(current);
    await browserSave(owner, current);
    await browserSave(owner, lesson());
    expect((await open('second')).project.threads[0].messages).toHaveLength(2);
  });

  it('leaves an automatically saved page unbound and preserves a managed study on sign-in', async () => {
    const account = 'user:' + randomUUID();
    const empty = stripToDesignTemplate(lesson());
    empty.threads = [];
    await browserSave(owner, empty);
    await open();
    expect(
      (await provider.runtimeStore.listSessions(course, owner)).filter(
        (s) => s.kind === GUIDED_KIND,
      ),
    ).toHaveLength(1);
    const study = await open('second', account);
    await run((tx) => saveGuidedStudyIn(tx, { ...study, project: lesson() }), account);
    await claimOwner(owner, account, { provider });
    const resumed = await open('second', account);
    expect(resumed.id).toBe(study.id);
    expect(resumed.project.threads[0].messages).toHaveLength(2);
  });

  it.each(['restart', 'waiting for opener', 'self-report'])(
    'protects a browser %s even without a submission',
    async (mode) => {
      const account = 'user:' + randomUUID();
      const cover = stripToDesignTemplate(lesson());
      normalizeProjectRuntime(cover);
      if (mode === 'waiting for opener') cover.uiPhase = 'workspace';
      if (mode === 'self-report')
        cover.proficiencyAssessment = explicitAssessment('advanced', 'self-report');
      await browserSave(owner, mode === 'restart' ? resetProjectProgress(cover) : cover);
      await browserSave(account, lesson());
      await claimOwner(owner, account, { provider });
      await expect(previewGuidedStudy(db, account, account, course, 'second')).rejects.toThrow(
        GuidedHistoryConflict,
      );
      await expect(open('second', account)).rejects.toThrow(GuidedHistoryConflict);
    },
  );

  it('binds all existing histories once and does not copy the author into shared studies', async () => {
    const old = session();
    await provider.runtimeStore.createSession(session());
    await provider.runtimeStore.createSession(old);
    await provider.runtimeStore.appendRecord(previous(old.id));
    expect(await isGuidedScene(db, course, 'first')).toBe(true);
    expect(await isGuidedScene(db, course, 'missing')).toBe(false);
    const [a, b] = await Promise.all([open(), open()]);
    expect(b).toMatchObject({ id: a.id, seq: 1 });
    expect(a.project.threads[0].messages).toHaveLength(2);
    expect(
      (await provider.runtimeStore.listSessions(course, owner)).filter(
        (s) => s.kind === GUIDED_KIND,
      ),
    ).toHaveLength(2);
    const second = await open('second');
    expect(second.id).not.toBe(a.id);
    expect(second.project.threads[0].messages).toHaveLength(2);
    const viewer = 'user:' + randomUUID();
    const own = await open('first', viewer);
    expect(own.project.threads[0].messages).toEqual([]);
    expect(await provider.runtimeStore.listSessions(course, viewer)).toHaveLength(1);
    expect(await getGuidedStudy(db, viewer, a.id)).toBeUndefined();
    expect(await getGuidedRevision(db, viewer, a.id)).toBeUndefined();
    await expect(run((tx) => saveGuidedStudyIn(tx, a), viewer)).rejects.toThrow(
      GuidedStudyConflict,
    );
  });

  it('recovers embedded work when the new owner had previously only visited the cover', async () => {
    const account = 'user:' + randomUUID();
    const visit = await open('first', account);
    expect(visit.project.threads[0].messages).toEqual([]);
    await claimOwner(owner, account, { provider });
    const adopted = await open('first', account);
    expect(adopted.id).not.toBe(visit.id);
    expect(adopted.project.threads[0].messages).toHaveLength(2);
    await expect(getGuidedRevision(db, account, visit.id)).rejects.toThrow(GuidedHistoryConflict);
    expect((await open('first', account)).id).toBe(adopted.id);
  });

  it('keeps unrelated scenes independent when a visitor claims work', async () => {
    const account = 'user:' + randomUUID();
    const first = await open();
    const second = await open('second', account);
    expect(await provider.runtimeStore.listSessions(course, owner)).toHaveLength(1);
    expect(await provider.runtimeStore.listSessions(course, account)).toHaveLength(1);
    await claimOwner(owner, account, { provider });
    expect((await open('first', account)).id).toBe(first.id);
    expect((await open('second', account)).id).toBe(second.id);
  });

  it.each(['anonymous', 'account'])(
    'keeps a pending study from the %s owner accessible despite a cover-only visit',
    async (side) => {
      const account = 'user:' + randomUUID();
      const activeOwner = side === 'anonymous' ? owner : account;
      const coverOwner = side === 'anonymous' ? account : owner;
      const active = await open('second', activeOwner);
      const pending = await run(
        (tx) => saveGuidedStudyIn(tx, { ...active, work: { status: 'pending' } }),
        activeOwner,
      );
      const cover = await open('second', coverOwner);
      await claimOwner(owner, account, { provider });
      expect((await open('second', account)).id).toBe(active.id);
      expect(await getGuidedRevision(db, account, active.id)).toBe(pending.seq);
      expect(await listPendingGuidedStudies(db, 10)).toContainEqual({
        ownerId: account,
        id: active.id,
      });
      await expect(getGuidedStudy(db, account, cover.id)).rejects.toThrow(GuidedStudyConflict);
      await expect(run((tx) => saveGuidedStudyIn(tx, cover), account)).rejects.toThrow(
        GuidedStudyConflict,
      );
      expect(await provider.runtimeStore.listRecords(GUIDED_PREFIX + cover.id)).toHaveLength(1);
    },
  );

  it('reopens a single stable study when neither visit went beyond the cover', async () => {
    const account = 'user:' + randomUUID();
    const a = await open('second');
    const b = await open('second', account);
    await claimOwner(owner, account, { provider });
    const current = await open('second', account);
    expect([a.id, b.id]).toContain(current.id);
    expect((await open('second', account)).id).toBe(current.id);
    const saved = await run((tx) => saveGuidedStudyIn(tx, current), account);
    expect((await open('second', account)).seq).toBe(saved.seq);
  });

  it('adopts a claimed browser history over an unstarted visit without deleting either log', async () => {
    const account = 'user:' + randomUUID();
    const cover = await open('second', account);
    const old = session();
    await provider.runtimeStore.createSession(old);
    await provider.runtimeStore.appendRecord(previous(old.id));
    await claimOwner(owner, account, { provider });
    const adopted = await open('second', account);
    expect(adopted.project.threads[0].messages).toHaveLength(2);
    expect((await open('second', account)).id).toBe(adopted.id);
    await expect(getGuidedRevision(db, account, cover.id)).rejects.toThrow(GuidedStudyConflict);
    expect(await provider.runtimeStore.listRecords(old.id)).toHaveLength(1);
    expect(await provider.runtimeStore.listRecords(GUIDED_PREFIX + cover.id)).toHaveLength(1);
  });

  it('rolls back the key and all bindings if another scene is ambiguous, leaving the browser path usable', async () => {
    const a = session(),
      b = session();
    for (const old of [a, b]) {
      await provider.runtimeStore.createSession(old);
      await provider.runtimeStore.appendRecord(previous(old.id));
    }
    const key = randomUUID();
    const accept = () =>
      run((tx) =>
        acceptCommandIn(
          tx,
          {
            type: 'pbl_study',
            action: 'open',
            key,
            request: { courseId: course, sceneId: 'first' },
          },
          async () => {
            const study = await openGuidedStudyIn(tx, course, 'first');
            return { id: study!.id, seq: study!.seq };
          },
        ),
      );
    await expect(accept()).rejects.toThrow(GuidedHistoryConflict);
    expect((await provider.runtimeStore.listSessions(course, owner)).map((s) => s.kind)).toEqual([
      'pbl',
      'pbl',
    ]);
    expect((await http('sessions/' + b.id, 'DELETE')).status).toBe(204);
    const fresh = await accept();
    expect(fresh.duplicate).toBe(false);
    expect(await accept()).toEqual({ ...fresh, duplicate: true });
  });

  it('rolls back the entire handoff when a snapshot loses only the second scene’s assessment', async () => {
    const store = provider.runtimeStore;
    const old = session();
    await store.createSession(old);
    const stale = previous(old.id);
    stale.payload.learnerState = extractLearnerState(stripToDesignTemplate(lesson()));
    const assessed = structuredClone(stale);
    assessed.id = randomUUID();
    assessed.payload.learnerState.proficiencyAssessment = explicitAssessment(
      'advanced',
      'self-report',
    );
    stale.payload.reason = 'self_heal';
    await store.appendRecord(assessed);
    await store.appendRecord(stale);

    const sessions = await store.listSessions(course, owner);
    const records = await store.listRecords(old.id);
    await expect(open('first')).rejects.toThrow(GuidedHistoryConflict);
    await expect(open('second')).rejects.toThrow(GuidedHistoryConflict);
    expect(await store.listSessions(course, owner)).toEqual(sessions);
    expect(await store.listRecords(old.id)).toEqual(records);
  });

  it('reports a history conflict without exposing embedded author progress', async () => {
    const viewer = 'user:' + randomUUID();
    for (const old of [session(), session()]) {
      await provider.runtimeStore.createSession({ ...old, learnerKey: viewer });
      await provider.runtimeStore.appendRecord(previous(old.id));
    }
    await expect(open('first', viewer)).rejects.toMatchObject({
      constructor: GuidedHistoryConflict,
    });
  });

  it('reserves private logs and refuses legacy creation, late writes, deletions and bulk clears', async () => {
    const old = session();
    expect((await http('sessions', 'POST', old)).status).toBe(201);
    const path = 'sessions/' + old.id;
    expect((await http(path + '/records', 'POST', previous(old.id))).status).toBe(201);
    const study = await open('second');
    const id = GUIDED_PREFIX + study.id;
    expect((await http('sessions/' + id)).status).toBe(404);
    expect((await http('sessions/' + id + '/records')).status).toBe(404);
    expect((await http('sessions/' + id + '/records', 'POST', previous(id))).status).toBe(404);
    expect((await http('sessions/' + id, 'DELETE')).status).toBe(204);
    for (const reserved of [
      session(GUIDED_PREFIX + randomUUID()),
      session(randomUUID(), GUIDED_KIND),
    ]) {
      expect((await http('sessions', 'POST', reserved)).status).toBe(409);
    }
    for (const response of [
      await http('sessions', 'POST', session()),
      await http(path + '/records', 'POST', previous(old.id)),
      await http(path + '/status', 'PATCH', { status: 'completed', updatedAt: iso }),
      await http(path, 'DELETE'),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'PROJECT_STUDY_MANAGED' } });
    }
    const ordinary = session(randomUUID(), 'chat');
    expect((await http('sessions', 'POST', ordinary)).status).toBe(201);
    const partition = 'stages/' + course + '/learners/' + encodeURIComponent(owner);
    expect(
      (await (await http(partition + '/sessions')).json()).map((s: { id: string }) => s.id).sort(),
    ).toEqual([ordinary.id, old.id].sort());
    expect((await http(partition, 'DELETE')).status).toBe(204);
    expect(await provider.runtimeStore.getSession(ordinary.id)).toBeUndefined();
    expect(await provider.runtimeStore.listRecords(old.id)).toHaveLength(1);
    expect(await getGuidedRevision(db, owner, study.id)).toBe(1);
  });

  it('serializes a stale browser append against an uncommitted takeover', async () => {
    const old = session();
    await provider.runtimeStore.createSession(old);
    const bound = Promise.withResolvers<void>();
    const opening = run(async (tx) => {
      const study = await openGuidedStudyIn(tx, course, 'second');
      bound.resolve();
      await expect
        .poll(async () => {
          const blocked = await tx.db.query(
            'SELECT 1 FROM pg_locks WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1',
          );
          return blocked.rows.length;
        })
        .toBe(1);
      return study;
    });
    const late = bound.promise.then(() =>
      http('sessions/' + old.id + '/records', 'POST', previous(old.id)),
    );
    const [study, response] = await Promise.all([opening, late]);
    expect(response.status).toBe(403);
    expect(await provider.runtimeStore.listRecords(old.id)).toHaveLength(0);
    expect((await open('second')).id).toBe(study?.id);
  });

  it('preserves work-only revisions, leases, language, and rejects stale completion after reset', async () => {
    const study = await open();
    const next = await run((tx) =>
      saveGuidedStudyIn(tx, {
        ...study,
        project: { ...study.project, language: 'ja-JP' },
        work: { status: 'pending' },
      }),
    );
    expect(await listPendingGuidedStudies(db, 10)).toContainEqual({ ownerId: owner, id: study.id });
    const busy = await run((tx) =>
      saveGuidedStudyIn(tx, { ...next, work: { status: 'pending', until: Date.now() + 60000 } }),
    );
    expect(await getGuidedRevision(db, owner, study.id)).toBe(3);
    expect(await getGuidedStudy(db, owner, study.id)).toMatchObject({
      project: { language: 'ja-JP' },
      work: busy.work,
    });
    expect(await listPendingGuidedStudies(db, 10)).not.toContainEqual({
      ownerId: owner,
      id: study.id,
    });
    const reset = await run((tx) =>
      saveGuidedStudyIn(tx, {
        ...busy,
        project: { ...stripToDesignTemplate(study.project), runtimeResetEpoch: 1 },
        work: undefined,
      }),
    );
    await expect(run((tx) => saveGuidedStudyIn(tx, busy))).rejects.toThrow(GuidedStudyConflict);
    await expect(run((tx) => saveGuidedStudyIn(tx, { ...busy, seq: reset.seq }))).rejects.toThrow(
      GuidedStudyConflict,
    );
    expect((await open()).project.threads[0].messages).toEqual([]);
    await db.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [course]);
    expect(await getGuidedStudy(db, owner, study.id)).toBeUndefined();
    expect(await getGuidedRevision(db, owner, study.id)).toBeUndefined();
  });

  it.each(['anonymous', 'account'])(
    'refuses a claimed legacy history alongside a guided study from the %s owner',
    async (guidedSide) => {
      const account = 'user:' + randomUUID();
      const guidedOwner = guidedSide === 'anonymous' ? owner : account;
      const legacyOwner = guidedSide === 'anonymous' ? account : owner;
      const old = { ...session(), learnerKey: legacyOwner };
      await provider.runtimeStore.createSession(old);
      await provider.runtimeStore.appendRecord(previous(old.id));
      const study = await open('second', guidedOwner);
      const pending = await run(
        (tx) => saveGuidedStudyIn(tx, { ...study, work: { status: 'pending' } }),
        guidedOwner,
      );

      await claimOwner(owner, account, { provider });
      for (const id of [old.id, GUIDED_PREFIX + study.id]) {
        expect(await provider.runtimeStore.getSession(id)).toMatchObject({ learnerKey: account });
      }
      await expect(open('second', account)).rejects.toThrow(GuidedStudyConflict);
      await expect(getGuidedStudy(db, account, study.id)).rejects.toThrow(GuidedStudyConflict);
      await expect(getGuidedRevision(db, account, study.id)).rejects.toThrow(GuidedStudyConflict);
      await expect(run((tx) => saveGuidedStudyIn(tx, pending), account)).rejects.toThrow(
        GuidedStudyConflict,
      );
      expect(await listPendingGuidedStudies(db, 10)).not.toContainEqual({
        ownerId: account,
        id: study.id,
      });
      await expect(open('first', account)).resolves.toMatchObject({ sceneId: 'first' });
    },
  );

  it('refuses two claimed bindings even on direct replay or maintenance', async () => {
    const account = 'user:' + randomUUID();
    const a = await open();
    const b = await open('first', account);
    await run((tx) => saveGuidedStudyIn(tx, { ...b, work: { status: 'pending' } }), account);
    await claimOwner(owner, account, { provider });
    expect(await getGuidedStudy(db, owner, a.id)).toBeUndefined();
    for (const id of [a.id, b.id]) {
      await expect(getGuidedStudy(db, account, id)).rejects.toThrow(GuidedStudyConflict);
      await expect(getGuidedRevision(db, account, id)).rejects.toThrow(GuidedStudyConflict);
    }
    expect(await listPendingGuidedStudies(db, 10)).not.toContainEqual({
      ownerId: account,
      id: b.id,
    });
    await expect(open('first', account)).rejects.toThrow(GuidedStudyConflict);
    await expect(open('second', account)).resolves.toMatchObject({ sceneId: 'second' });
  });
});
