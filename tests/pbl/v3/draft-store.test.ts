import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DSL_VERSION, type PBLV3Reference } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/document/pg';
import { upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { ensureGenerationRunSchema } from '@/lib/persistence/generation-runs';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  CourseGeneratingError,
  claimNextGenerationRun,
  createGenerationRun,
  discardGenerationRun,
  fenceGenerationRunWriteIn,
  GenerationRunLeaseLostError,
} from '@/lib/server/generation/run/store';
import {
  bindDraft,
  readDraft,
  saveDraft,
  markVerified,
  DraftConflict,
  type DraftScope,
} from '@/lib/server/pbl-v3/generation/draft-store';
import { compileSource, type ProjectSource } from '@/lib/server/pbl-v3/generation/source';
import { exportProjectPackage, installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { pythonDraft } from './author-fixture';

vi.mock('server-only', () => ({}));

// One PGlite connection, checked out by one transaction at a time.
class DraftPool {
  private available = Promise.resolve();
  constructor(readonly db: PGlite) {}
  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }
  async connect() {
    const waiting = this.available;
    let release!: () => void;
    this.available = new Promise<void>((resolve) => {
      release = resolve;
    });
    await waiting;
    return { query: this.query.bind(this), release };
  }
  async end() {}
}

const ownerId = 'user:project-author';
const {
  profile,
  outcome,
  cases,
  starter,
  application,
  reference,
  negative,
  check,
  preview,
  contract,
  guidance,
  quiz,
  decision,
  ...intro
} = pythonDraft();
const behavior = {
  cases,
  learnerTask: 'Count the blocks.',
  preview: 'Enter steps.',
  acceptance: ['Returns the correct total.'],
};
const lesson = {
  ...intro,
  milestones: [
    {
      id: 'm1',
      behaviorIds: ['result'],
      decisions: [{ id: 'approach', ...decision }],
      contract,
      guidance,
      quiz,
    },
  ],
};
const source = {
  formatVersion: 1,
  design: { profile, outcome, behaviors: [{ id: 'result', ...behavior }] },
  lesson,
  application: { starter, application },
  preview: { checks: [{ behaviorId: 'result', ...preview }] },
  assessment: {
    checks: [
      {
        behaviorId: 'result',
        references: [{ id: 'formula', method: 'Closed form', files: reference }],
        negative,
        check,
        failsCase: 1,
      },
    ],
  },
} satisfies ProjectSource;

function page(stageId: string, ref: PBLV3Reference, order = 1, id = 'project') {
  return {
    id,
    stageId,
    order,
    type: 'pbl' as const,
    title: 'Project',
    createdAt: 1,
    updatedAt: 1,
    content: { type: 'pbl' as const, projectV3: ref },
  };
}
function course(id: string, scenes: ReturnType<typeof page>[] = []) {
  return { stage: { id, name: id, createdAt: 1, updatedAt: 1 }, scenes };
}

describe('private project author drafts', () => {
  let db: PGlite;
  let courses: Awaited<ReturnType<typeof getOwnerScopedDocumentStore>>;
  let ref: PBLV3Reference;
  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
    const url = 'postgres://private-project-drafts';
    vi.stubEnv('DATABASE_URL', url);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    await getServerPersistenceProvider(url, () => new DraftPool(db) as never);
    courses = await getOwnerScopedDocumentStore(ownerId);
    ref = await installProjectPackage(ownerId, compileSource(source).bundle);
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.close();
  });

  it('reads an early partial draft as versioned source without rewriting it', async () => {
    const scope = { ownerId, stageId: 'unversioned', order: 1 };
    await courses.createDocument(course(scope.stageId));
    const legacy = {
      design: { profile, outcome, ...behavior },
      lesson: { ...intro, contract, guidance, quiz, decision },
    };
    await db.query(
      `INSERT INTO pbl_project_drafts(owner_id,stage_id,target,revision,source)
       VALUES ($1, $2, 'page:1', 1, $3::jsonb)`,
      [ownerId, scope.stageId, JSON.stringify(legacy)],
    );
    expect((await readDraft(scope)).source).toEqual({
      formatVersion: 1,
      design: source.design,
      lesson,
    });
    expect(
      (await db.query('SELECT source FROM pbl_project_drafts WHERE stage_id=$1', [scope.stageId]))
        .rows,
    ).toEqual([{ source: legacy }]);
  });

  it('keeps partial work private and rejects a second writer and late verification', async () => {
    const scope = { ownerId, stageId: 'collaboration', order: 1 };
    await courses.createDocument(course(scope.stageId));
    expect(await readDraft(scope)).toEqual({ revision: 0, source: {}, verified: false });
    const partial = { formatVersion: 1 as const, design: source.design };
    const results = await Promise.allSettled([
      saveDraft(scope, 0, partial),
      saveDraft(scope, 0, partial),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(DraftConflict);
    expect(await readDraft(scope)).toEqual({ revision: 1, source: partial, verified: false });
    await expect(readDraft({ ...scope, ownerId: 'user:other' })).rejects.toThrow(DraftConflict);
    await expect(saveDraft({ ...scope, ownerId: 'user:other' }, 1, source)).rejects.toThrow(
      DraftConflict,
    );
    expect((await readDraft({ ...scope, order: 2 })).revision).toBe(0);
    await saveDraft(scope, 1, source);
    await expect(markVerified(scope, 1)).rejects.toThrow(DraftConflict);
    await markVerified(scope, 2);
    expect((await saveDraft(scope, 2, source)).verified).toBe(false);
    await expect(saveDraft(scope, 2, partial)).rejects.toThrow(DraftConflict);
    expect((await readDraft(scope)).source).toEqual(source);
    await courses.deleteDocument(scope.stageId);
    await expect(readDraft(scope)).rejects.toThrow(DraftConflict);
    expect(
      (await db.query('SELECT 1 FROM pbl_project_drafts WHERE stage_id=$1', [scope.stageId])).rows,
    ).toHaveLength(0);
  });

  it('publishes only the exact verified source, follows reorders and forks copies independently', async () => {
    const stageId = 'workbench';
    const scope = { ownerId, stageId, order: 1 };
    await courses.createDocument(course(stageId));
    const scene = page(stageId, ref);
    const existing = { ...scope, sceneId: scene.id, assetId: ref.assetId! };
    const publish = (revision: number) =>
      courses.putScene(stageId, scene, {
        inTransaction: (tx) => bindDraft(tx, scope, revision, scene.id, ref.assetId!),
      });
    await saveDraft(scope, 0, source);
    await expect(publish(1)).rejects.toThrow(DraftConflict);
    expect(await courses.getScene(stageId, scene.id)).toBeNull();
    await markVerified(scope, 1);
    await expect(publish(2)).rejects.toThrow(DraftConflict);
    await publish(1);
    await expect(readDraft(scope)).rejects.toThrow(DraftConflict);
    expect(await readDraft(existing)).toEqual({ revision: 1, source, verified: true });
    await expect(readDraft({ ...existing, assetId: 'different' })).rejects.toThrow(DraftConflict);
    await expect(readDraft({ ...existing, sceneId: 'different' })).rejects.toThrow(DraftConflict);
    const exported = await exportProjectPackage(ownerId, stageId, ref);
    expect(exported).toEqual(compileSource(source).bundle);
    expect(JSON.stringify(await courses.loadDocument(stageId))).not.toContain('Closed form');
    await courses.putScene(stageId, { ...scene, order: 2 });
    await expect(readDraft(existing)).rejects.toThrow(DraftConflict);
    const moved = { ...existing, order: 2 };
    expect((await readDraft(moved)).source).toEqual(source);
    const unpublished = { ...source, lesson: { ...lesson, title: 'A private revision' } };
    await saveDraft(moved, 1, unpublished);
    await markVerified(moved, 2);
    await courses.putScene(stageId, page(stageId, ref, 1, 'copy'));
    const copy = { ...existing, sceneId: 'copy' };
    await expect(saveDraft(copy, 0, source)).rejects.toThrow(DraftConflict);
    expect(await readDraft(copy)).toEqual({ revision: 1, source, verified: false });
    await saveDraft(copy, 1, { ...source, lesson: { ...lesson, title: 'Copy' } });
    expect((await readDraft(moved)).source).toEqual(unpublished);
    await courses.deleteScene(stageId, scene.id);
    expect((await readDraft(copy)).source.lesson?.title).toBe('Copy');
    await courses.deleteScene(stageId, 'copy');
    expect(
      (await db.query('SELECT 1 FROM pbl_project_drafts WHERE stage_id=$1', [stageId])).rows,
    ).toHaveLength(0);
  });

  it('keeps the published package unchanged during edits and atomically replaces its binding', async () => {
    const stageId = 'republish';
    const scope = { ownerId, stageId, order: 1 };
    await courses.createDocument(course(stageId));
    await saveDraft(scope, 0, source);
    await markVerified(scope, 1);
    await courses.putScene(stageId, page(stageId, ref), {
      inTransaction: (tx) => bindDraft(tx, scope, 1, 'project', ref.assetId!),
    });
    const existing = { ...scope, sceneId: 'project', assetId: ref.assetId! };
    // An edit to a private field must not overwrite the published source of
    // the previous installation, even if the learner-facing files are equal.
    const edited = structuredClone(source);
    edited.assessment.checks[0]!.references[0]!.method = 'Pairwise summation';
    await saveDraft(existing, 1, edited);
    const replacement = await installProjectPackage(ownerId, compileSource(edited).bundle);
    expect(replacement.assetId).not.toBe(ref.assetId);
    const replace = () =>
      courses.mutateScene(
        stageId,
        'project',
        () => page(stageId, replacement),
        (tx) => bindDraft(tx, existing, 2, 'project', replacement.assetId!),
      );
    await expect(replace()).rejects.toThrow(DraftConflict);
    expect(await exportProjectPackage(ownerId, stageId, ref)).toEqual(compileSource(source).bundle);
    await markVerified(existing, 2);
    await expect(
      courses.putScene(stageId, page(stageId, ref), {
        inTransaction: (tx) => bindDraft(tx, existing, 2, 'project', ref.assetId!),
      }),
    ).rejects.toThrow(DraftConflict);
    expect(await replace()).toBe(true);
    await expect(readDraft(existing)).rejects.toThrow(DraftConflict);
    expect(await readDraft({ ...existing, assetId: replacement.assetId! })).toEqual({
      source: edited,
      revision: 2,
      verified: true,
    });
    expect(await exportProjectPackage(ownerId, stageId, replacement)).toEqual(
      compileSource(edited).bundle,
    );
  });

  it('restores a published source only through a live installation of the same owner', async () => {
    const anonymous = 'anon:0b5a3f4e-8c1d-4e2f-9a3b-1c2d3e4f5a6c';
    const author = 'user:claimed-author';
    const original = await getOwnerScopedDocumentStore(anonymous);
    const scope = { ownerId: anonymous, stageId: 'original', order: 1 };
    const installed = await installProjectPackage(anonymous, compileSource(source).bundle);
    await original.createDocument(course(scope.stageId));
    await saveDraft(scope, 0, source);
    await markVerified(scope, 1);
    const publish = (rollback: boolean) =>
      original.putScene(scope.stageId, page(scope.stageId, installed), {
        inTransaction: async (tx) => {
          await bindDraft(tx, scope, 1, 'project', installed.assetId!);
          if (rollback) throw new Error('Cancelled');
        },
      });
    await expect(publish(true)).rejects.toThrow('Cancelled');
    expect(
      (
        await db.query('SELECT published_source FROM pbl_project_installations WHERE asset_id=$1', [
          installed.assetId,
        ])
      ).rows,
    ).toEqual([{ published_source: null }]);
    await publish(false);
    // The signed-in owner already holds an identical, runtime-only import.
    const claimed = await getOwnerScopedDocumentStore(author);
    const prior = await installProjectPackage(author, compileSource(source).bundle);
    await claimed.createDocument(course('prior-import', [page('prior-import', prior)]));
    await claimOwner(anonymous, author);
    const archive = await exportProjectPackage(author, scope.stageId, installed);
    expect(JSON.stringify(archive)).not.toContain('Closed form');

    const reimport = async (ownerId: string, stageId: string) => {
      const ref = await installProjectPackage(ownerId, archive);
      const store = await getOwnerScopedDocumentStore(ownerId);
      await store.createDocument(course(stageId, [page(stageId, ref)]));
      return { ownerId, stageId, order: 1, sceneId: 'project', assetId: ref.assetId! };
    };
    const foreign = await reimport('user:other', 'foreign-import');
    expect(foreign.assetId).not.toBe(installed.assetId);
    await expect(readDraft(foreign)).rejects.toThrow(DraftConflict);
    await expect(readDraft({ ...foreign, assetId: installed.assetId })).rejects.toThrow(
      DraftConflict,
    );
    const own = await reimport(author, 'own-import');
    expect(own.assetId).toBe(installed.assetId);
    await claimed.deleteDocument(scope.stageId);
    expect(await readDraft(own)).toEqual({ revision: 1, verified: false, source });
    await claimed.deleteDocument(own.stageId);
    const retired = await reimport(author, 'later-import');
    expect(retired.assetId).toBe(prior.assetId);
    await expect(readDraft(retired)).rejects.toThrow(DraftConflict);
  });

  it('migrates a stale course with its new project and runs each publication hook only once', async () => {
    const stageId = 'older-course';
    const scope = { ownerId, stageId, order: 2 };
    const old = { ...legacyPBLSceneFixture, stageId };
    if (old.content.type !== 'pbl' || !old.content.projectConfig)
      throw new Error('Missing fixture');
    const v2 = {
      ...page(stageId, ref, 1, 'practice'),
      content: {
        type: 'pbl' as const,
        projectV2: upgradeLegacyPBLConfigToProjectV2(old.content.projectConfig),
      },
    };
    const outline = { outlines: [], generationComplete: true };
    await courses.createDocument({ ...course(stageId), scenes: [old, v2], outline });
    await db.query(
      "UPDATE document_stages SET data=jsonb_set(data,'{dslVersion}','\"0.2.0\"') WHERE id=$1",
      [stageId],
    );
    const storedVersion = async () =>
      (
        await db.query<{ version: string }>(
          "SELECT data->>'dslVersion' AS version FROM document_stages WHERE id=$1",
          [stageId],
        )
      ).rows[0]!.version;
    const before = await courses.loadDocument(stageId);
    expect(await storedVersion()).toBe('0.2.0');
    await saveDraft(scope, 0, source);
    await markVerified(scope, 1);
    const scene = page(stageId, ref, 2);
    const mutate = vi.fn(() => scene);
    const bind = vi.fn(async (tx: Queryable, wrote: boolean) => {
      expect(wrote).toBe(true);
      await bindDraft(tx, scope, 1, scene.id, ref.assetId!);
    });
    await expect(
      courses.mutateScene(stageId, scene.id, mutate, async (tx, wrote) => {
        await bind(tx, wrote);
        throw new Error('Cancel publication');
      }),
    ).rejects.toThrow('Cancel publication');
    expect(bind).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(await storedVersion()).toBe('0.2.0');
    expect(await courses.loadDocument(stageId)).toEqual(before);
    expect((await readDraft(scope)).verified).toBe(true);
    expect(await courses.mutateScene(stageId, scene.id, mutate, bind)).toBe(true);
    expect(bind).toHaveBeenCalledTimes(2);
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(await storedVersion()).toBe(DSL_VERSION);
    const after = await courses.loadDocument(stageId);
    expect(after?.outline).toEqual(outline);
    expect(after?.scenes).toEqual([...before!.scenes, scene]);
    expect(
      (await readDraft({ ...scope, sceneId: scene.id, assetId: ref.assetId! })).source,
    ).toEqual(source);
  });

  it('rejects another page at the same order and rolls back the attempted write', async () => {
    const stageId = 'occupied';
    const scope = { ownerId, stageId, order: 1 };
    await courses.createDocument(course(stageId));
    await saveDraft(scope, 0, source);
    await markVerified(scope, 1);
    await courses.putScene(stageId, page(stageId, ref, 1, 'other'));
    await expect(readDraft(scope)).rejects.toThrow(DraftConflict);
    await expect(
      courses.putScene(stageId, page(stageId, ref), {
        inTransaction: (tx) => bindDraft(tx, scope, 1, 'project', ref.assetId!),
      }),
    ).rejects.toThrow(DraftConflict);
    expect((await courses.loadDocument(stageId))?.scenes.map((s) => s.id)).toEqual(['other']);
  });

  it('keeps the workbench out of a paused course until generation completes', async () => {
    const scope = { ownerId, stageId: 'in-progress', order: 2 };
    await courses.createDocument(course(scope.stageId));
    const store = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    await ensureGenerationRunSchema(store.pool);
    await db.query(
      "INSERT INTO generation_runs(id,owner_id,input,state,stage_id) VALUES ('paused-run',$1,'{}','paused',$2)",
      [ownerId, scope.stageId],
    );
    await expect(readDraft(scope)).rejects.toThrow(CourseGeneratingError);
    await expect(saveDraft(scope, 0, source)).rejects.toThrow(CourseGeneratingError);
    await db.query("UPDATE generation_runs SET state='completed' WHERE id='paused-run'");
    expect((await readDraft(scope)).revision).toBe(0);
  });

  it('allows the first page before course creation, then binds it in the create transaction', async () => {
    const stageId = 'first';
    const fence = vi.fn().mockResolvedValue(undefined);
    const scope = { ownerId, stageId, order: 0, runId: 'first-run', fence };
    await expect(readDraft({ ownerId, stageId, order: 0 })).rejects.toThrow(DraftConflict);
    await expect(readDraft({ ...scope, fence: undefined })).rejects.toThrow(DraftConflict);
    await saveDraft(scope, 0, source);
    expect((await readDraft({ ...scope, runId: 'another-run' })).revision).toBe(0);
    await markVerified(scope, 1);
    await courses.createDocument(course(stageId, [page(stageId, ref, 0)]), {
      inTransaction: (tx) => bindDraft(tx, scope, 1, 'project', ref.assetId!),
    });
    expect(fence).toHaveBeenCalledTimes(3);
    expect(
      (await readDraft({ ownerId, stageId, order: 0, sceneId: 'project', assetId: ref.assetId! }))
        .source,
    ).toEqual(source);
    expect(
      (await db.query('SELECT run_id FROM pbl_project_drafts WHERE stage_id=$1', [stageId])).rows,
    ).toEqual([{ run_id: null }]);
  });

  it('forwards unpublished work on claim and discards it when an unstarted course is cancelled', async () => {
    const anonymous = 'anon:0b5a3f4e-8c1d-4e2f-9a3b-1c2d3e4f5a6b';
    const run = await createGenerationRun(
      anonymous,
      {
        requirement: 'Build a staircase',
        materialIds: [],
        interactive: false,
        taskEngine: false,
        agents: { mode: 'auto' },
        learnerProfile: { nickname: 'Sam', bio: '' },
        outlineReview: 'wait',
      },
      { maxActiveRunsPerOwner: 2, maxWaitingRunsPerOwner: 2 },
    );
    const claim = await claimNextGenerationRun('draft-worker', {
      leaseTtlMs: 60_000,
      maxTakeovers: 3,
      runId: run.id,
    });
    const scope: DraftScope = {
      ownerId: anonymous,
      stageId: 'pending',
      order: 1,
      runId: run.id,
      fence: (tx) => fenceGenerationRunWriteIn(tx, claim!.lease),
    };
    await saveDraft(scope, 0, source);
    await claimOwner(anonymous, ownerId);
    expect((await readDraft(scope)).source).toEqual(source);
    expect((await readDraft({ ...scope, ownerId })).source).toEqual(source);
    await discardGenerationRun(run.id, ownerId);
    await expect(saveDraft(scope, 1, source)).rejects.toThrow(GenerationRunLeaseLostError);
    expect(
      (await db.query('SELECT 1 FROM pbl_project_drafts WHERE run_id=$1', [run.id])).rows,
    ).toHaveLength(0);
  });
});
