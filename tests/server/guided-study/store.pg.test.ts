import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { handlePersistenceRequest } from '@/app/api/persistence/[...path]/route';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import type { AppScene } from '@/lib/types/stage';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { extractLearnerState, stripToDesignTemplate } from '@/lib/pbl/v2/runtime/learner-state';
import { pblSnapshotRecordPayload } from '@/lib/pbl/v2/runtime/record-payloads';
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
    await createOwnerBoundDocumentStore<AppScene>({
      ownerId: owner,
      pool: db,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
      createHooks: { name: 'none' },
    }).saveDocument({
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

  it('binds all scenes once, takes the correct session and does not copy the author into shared studies', async () => {
    const old = session();
    await provider.runtimeStore.createSession(session());
    await provider.runtimeStore.createSession(old);
    await provider.runtimeStore.appendRecord(previous(old.id));
    expect(await isGuidedScene(db, course, 'first')).toBe(true);
    expect(await isGuidedScene(db, course, 'missing')).toBe(false);
    const [a, b] = await Promise.all([open(), open()]);
    expect(b).toMatchObject({ id: a.id, seq: 1 });
    expect(a.project.threads[0].messages).toHaveLength(2);
    const second = await open('second');
    expect(second.id).not.toBe(a.id);
    expect(second.project.threads[0].messages).toHaveLength(2);
    const viewer = 'user:' + randomUUID();
    const own = await open('first', viewer);
    expect(own.project.threads[0].messages).toEqual([]);
    expect(await getGuidedStudy(db, viewer, a.id)).toBeUndefined();
    expect(await getGuidedRevision(db, viewer, a.id)).toBeUndefined();
    await expect(run((tx) => saveGuidedStudyIn(tx, a), viewer)).rejects.toThrow(
      GuidedStudyConflict,
    );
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

  it('does not allow a shared reader to fall back to embedded author progress', async () => {
    const viewer = 'user:' + randomUUID();
    for (const old of [session(), session()]) {
      await provider.runtimeStore.createSession({ ...old, learnerKey: viewer });
      await provider.runtimeStore.appendRecord(previous(old.id));
    }
    await expect(open('first', viewer)).rejects.toMatchObject({
      constructor: GuidedStudyConflict,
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
  });
});
