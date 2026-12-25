import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DSL_VERSION, type PBLV3Reference } from '@openmaic/dsl';
import { DocumentVersionError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import { upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { ensureGenerationRunSchema } from '@/lib/persistence/generation-runs';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  buildDslCourseToolset,
  projectToolsAfterRead,
  type CourseStore,
  type CourseToolDeps,
} from '@/lib/server/agent-runtime/course-tools';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { sceneBinding } from '@/lib/server/pbl-v3/publication-study';
import {
  configurePersistenceHooks,
  resetPersistenceHooksForTests,
} from '@/lib/server/persistence-hooks/registry';
import * as verification from '@/lib/server/pbl-v3/generation/verify';
import { CourseGeneratingError } from '@/lib/server/generation/run/store';
import {
  bindDraft,
  hasPendingDraft,
  readDraft,
  saveDraft,
  markVerified,
  DraftConflict,
} from '@/lib/server/pbl-v3/generation/draft-store';
import {
  compileSource,
  partOrder,
  type CompleteProjectSource,
} from '@/lib/server/pbl-v3/generation/source';
import {
  exportProjectPackage,
  installProjectPackage,
  resolveProject,
} from '@/lib/server/pbl-v3/project-resolver';
import { authorSource, guideRead } from './author-fixture';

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
  on() {}
  async end() {}
}

const ownerId = 'user:project-author';
const source = authorSource();
const { lesson } = source;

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

  it('revokes a concurrent success for the same revision only', async () => {
    const { checkRevision } = await import('@/lib/server/pbl-v3/generation/operations');
    const scope = { ownerId, stageId: 'overlap', order: 1 };
    await courses.createDocument(course(scope.stageId));
    const draft = await saveDraft(scope, 0, source);
    const pending = Promise.withResolvers<never>();
    const probe = vi.spyOn(verification, 'verifyProject').mockReturnValueOnce(pending.promise);
    try {
      const check = checkRevision(scope, draft, 'all');
      await markVerified(scope, draft.revision);
      pending.reject(new verification.InvalidCandidate('preview', 'Missing result'));
      await expect(check).rejects.toThrow(verification.InvalidCandidate);
      expect((await readDraft(scope)).verified).toBe(false);

      const newer = await saveDraft(scope, draft.revision, source);
      await markVerified(scope, newer.revision);
      await expect(markVerified(scope, draft.revision, false)).rejects.toThrow(DraftConflict);
      expect((await readDraft(scope)).verified).toBe(true);
    } finally {
      probe.mockRestore();
    }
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
    expect(await hasPendingDraft(scope)).toBe(true);
    expect(await hasPendingDraft({ ...scope, ownerId: 'user:other' })).toBe(false);
    expect(await hasPendingDraft({ ...scope, order: 2 })).toBe(false);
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
    expect(await hasPendingDraft(scope)).toBe(true);
    await publish(1);
    expect(await hasPendingDraft(scope)).toBe(false);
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

  it('edits and rechecks a recovered workbench draft and keeps prior studies separate on recreation', async () => {
    const stageId = 'recreate';
    const scope = { ownerId, stageId, order: 1 };
    const input = { stageId, order: 1, title: 'Stairs' };
    await courses.createDocument(course(stageId));
    const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const studies = new LearningStore(pool);
    const available = vi.spyOn(verification, 'runnableProjectsAvailable').mockResolvedValue(true);
    // Exercise the actual tools, persistence and publication. Only sandbox execution is stubbed.
    const verify = vi.spyOn(verification, 'verifyProject').mockResolvedValue(undefined);
    const session = () => {
      const deps: CourseToolDeps = {
        store: courses as CourseStore,
        ownerId,
        projectFence: async () => {},
        stageAccess: async () => ({ kind: 'owned' }),
        onCheckpoint: vi.fn(),
      };
      const tools = [...buildDslCourseToolset(deps), ...projectToolsAfterRead(deps)([guideRead])];
      return (name: string, args: object) =>
        tools.find((tool) => tool.name === name)!.execute('call', args as never);
    };
    const target = { stageId, order: 1 };
    const publish = async () => {
      const create = session();
      const { projectKey } = (await create('read_project', target)).details as {
        projectKey: string;
      };
      const draft = { ...target, projectKey };
      let revision = 0;
      for (const part of partOrder) {
        const result = await create('write_project', {
          ...draft,
          revision,
          part,
          value: source[part],
        });
        revision += 1;
        expect(result).toMatchObject({ details: { revision, verified: false } });
      }
      expect(await create('check_project', { ...draft, revision, scope: 'all' })).toMatchObject({
        details: { verified: true },
      });

      // A new session has no local calls. It must rediscover the draft before editing it.
      const call = session();
      expect(await call('read_project', target)).toMatchObject({
        details: { projectKey, revision, verified: true },
      });
      const decision = {
        ...lesson.milestones[0]!.decisions[0]!,
        prompt: 'Which implementation scales better and why?',
      };
      const edit = await call('write_project', {
        ...draft,
        revision,
        part: 'decision',
        value: decision,
      });
      revision += 1;
      expect(edit).toMatchObject({ details: { revision, verified: false } });
      const args = { ...input, projectKey, revision };
      expect(await call('publish_project', args)).toMatchObject({ isError: true });
      expect((await courses.loadDocument(stageId))!.scenes).toHaveLength(0);
      expect(await call('check_project', { ...draft, revision, scope: 'all' })).toMatchObject({
        details: { verified: true },
      });
      expect(await call('publish_project', args)).not.toMatchObject({ isError: true });
      // The stale empty-position key cannot publish again.
      expect(await call('publish_project', args)).toMatchObject({
        details: { error: 'project-conflict' },
      });
      const scene = (await courses.loadDocument(stageId))!.scenes[0]!;
      if (scene.content.type !== 'pbl' || !scene.content.projectV3)
        throw new Error('Missing project');
      const { id } = scene;
      const published = scene.content.projectV3;
      const saved = await readDraft({ ...scope, sceneId: id, assetId: published.assetId! });
      expect(saved.source).toEqual({
        ...source,
        lesson: { ...lesson, milestones: [{ ...lesson.milestones[0], decisions: [decision] }] },
      });
      return {
        id,
        published,
        remove: () => call('edit_deck', { stageId, op: 'delete', sceneId: id }),
      };
    };
    try {
      const first = await publish();
      await db.query(
        `INSERT INTO pbl_v3_studies(id,owner_id,stage_id,scene_id,project_id,project_version,state)
          VALUES ('prior',$1,$2,$3,$4,$5,'{"status":"completed","collected":{},"position":{}}')`,
        [ownerId, stageId, first.id, first.published.id, first.published.version],
      );
      expect(await first.remove()).not.toMatchObject({ isError: true });
      // Even an identical package at the same position is a new assignment.
      const next = await publish();
      expect(await studies.findForScene(ownerId, stageId, first.id)).toMatchObject({ id: 'prior' });
      expect(await studies.findForScene(ownerId, stageId, next.id)).toBeNull();
    } finally {
      verify.mockRestore();
      available.mockRestore();
    }
  });

  const startStudy = async (
    studies: LearningStore,
    stageId: string,
    projectRef: PBLV3Reference,
    learnerId = ownerId,
  ) =>
    studies.create(
      {
        ownerId: learnerId,
        authorId: ownerId,
        stageId,
        sceneId: 'project',
        projectId: projectRef.id,
        version: projectRef.version,
        projectRef,
      },
      startOrchestration(
        (await resolveProject(ownerId, stageId, projectRef, undefined, 'project')).definition,
      ),
    );

  async function preparePublication(
    stageId: string,
    revision: number,
    next: CompleteProjectSource,
    previous?: PBLV3Reference,
  ) {
    const scope = { ownerId, stageId, order: 1 };
    const target = previous ? { ...scope, sceneId: 'project', assetId: previous.assetId! } : scope;
    await saveDraft(target, revision - 1, next);
    return async () => {
      await markVerified(target, revision);
      const installed = await installProjectPackage(ownerId, compileSource(next).bundle);
      await courses.putScene(stageId, page(stageId, installed), {
        inTransaction: (tx) => bindDraft(tx, target, revision, 'project', installed.assetId!),
      });
      return installed;
    };
  }

  it('keeps a shared learner on their original project when the author changes the assessment', async () => {
    const stageId = 'shared-study';
    const learner = 'user:learner';
    resetPersistenceHooksForTests();
    onTestFinished(() => resetPersistenceHooksForTests());
    configurePersistenceHooks({
      name: 'shared-project',
      library: {
        name: 'shared',
        list: async ({ principal }) => (principal.ownerId === learner ? [stageId] : []),
      },
    });
    await courses.createDocument(course(stageId));
    const studies = await LearningStore.open();
    const first = await (await preparePublication(stageId, 1, source))();
    const original = await startStudy(studies, stageId, first, learner);
    const next = structuredClone(source);
    next.assessment.checks[0]!.check += '\n# Revised task';
    const second = await (await preparePublication(stageId, 2, next, first))();
    expect(second.checksum).not.toBe(first.checksum);
    const current = (id: string) =>
      sceneBinding(studies.pool, id, stageId, 'project', undefined, ownerId);
    expect(await current(learner)).toEqual({ id: original.id });
    expect(await current('user:new-learner')).toBeNull();
  });

  it('refreshes only the verified standalone preview while work and completion stay pinned', async () => {
    const stageId = 'restyle';
    await courses.createDocument(course(stageId));
    const studies = await LearningStore.open();
    const current = () => studies.findForScene(ownerId, stageId, 'project');
    const html = source.application.starter['steps.html']!;
    const prepare = (revision: number, text: string, previous?: PBLV3Reference) => {
      const next = structuredClone(source);
      next.application.starter['steps.html'] = text;
      return preparePublication(stageId, revision, next, previous);
    };
    const first = await (await prepare(1, html))();
    const original = await startStudy(studies, stageId, first);
    await db.query(
      `UPDATE pbl_v3_studies SET environment_id='same', state=jsonb_set(state,'{position,stageIndex}','1') WHERE id=$1`,
      [original.id],
    );
    const before = await current();
    expect(before?.state.position.stageIndex).toBe(1);
    const purple = html.replace('</title>', '</title><style>body{color:purple}</style>');
    const publish = await prepare(2, purple, first);
    const { assertLearningPreview } = await import('@/lib/server/pbl-v3/application');
    const preview = () => assertLearningPreview(ownerId, 'pbl-' + original.id, 'same', 8713, true);
    expect(await preview()).toBe(html);
    const second = await publish();
    expect(await current()).toMatchObject({
      id: original.id,
      environment_id: 'same',
      state: before!.state,
      project_reference: first,
      previewChecksum: second.checksum,
    });
    expect(await preview()).toBe(purple);
    await expect(
      assertLearningPreview(ownerId, 'pbl-' + original.id, 'stale', 8713, true),
    ).rejects.toThrow('revoked');
    expect(await studies.findForScene('other', stageId, 'project')).toBeNull();
    expect((await studies.get(original.id, ownerId)).project!.files['steps.html']).toBe(html);
    // Prior clients may already have opened an empty study after completion.
    await db.query(
      `UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','"completed"') WHERE id=$1`,
      [original.id],
    );
    await startStudy(studies, stageId, second);
    expect(await current()).toMatchObject({ id: original.id, state: { status: 'completed' } });
    const mint = purple.replace('purple', 'green');
    const third = await (await prepare(3, mint, second))();
    expect(await preview()).toBe(mint);
    const interactive = mint.replace('encodeURIComponent(n)', 'encodeURIComponent(n + 1)');
    const fourth = await (await prepare(4, interactive, third))();
    expect(await current()).toMatchObject({
      id: original.id,
      environment_id: 'same',
      state: { status: 'completed' },
    });
    expect(await preview()).toBe(interactive);
    const incompatible = structuredClone(source);
    incompatible.application.starter['serve.py'] += '\n# Changed server';
    const replace = await preparePublication(stageId, 5, incompatible, fourth);
    await expect(replace()).rejects.toThrow('active workspace');
    expect(await current()).toMatchObject({
      id: original.id,
      environment_id: 'same',
      state: { status: 'completed' },
    });
    expect(await preview()).toBe(interactive);
  });

  it('revises tests and decisions on the same workspace, preserving the original report', async () => {
    const stageId = 'revise-study';
    await courses.createDocument(course(stageId));
    const studies = await LearningStore.open();
    const current = () => studies.findForScene(ownerId, stageId, 'project');
    const first = await (await preparePublication(stageId, 1, source))();
    const original = await startStudy(studies, stageId, first);
    const { id, state } = original;
    expect(state.journey).toBe('four-stage');
    state.status = 'completed';
    state.position.stageIndex = 3;
    Object.assign(state.milestones[0]!, {
      status: 'completed',
      stageIndex: 3,
      completedStageIndexes: [0, 1, 2, 3],
      evaluationIds: ['pass'],
    });
    state.decisionRevisions = { method: 1 };
    state.collected.steps!.openedStages = [0, 1, 2, 3];
    const report = { title: 'Original report', revision: original.revision };
    await db.query(`UPDATE pbl_v3_studies SET environment_id='same', state=$2 WHERE id=$1`, [
      id,
      JSON.stringify(state),
    ]);
    await db.query(
      `INSERT INTO pbl_v3_reports(study_id,completion_revision,attempt,status,document)
       VALUES($1,$2,'report','ready',$3)`,
      [id, original.revision, JSON.stringify(report)],
    );
    const before = (await current())!.project!;
    const next = structuredClone(source);
    const purple = before.files['steps.html']!.replace(
      '</title>',
      '</title><style>body{color:purple}</style>',
    );
    next.application.starter['steps.html'] = purple;
    const second = await (await preparePublication(stageId, 2, next, first))();
    expect(await current()).toMatchObject({
      id,
      state,
      environment_id: 'same',
      previewChecksum: second.checksum,
    });

    const { assertLearningPreview } = await import('@/lib/server/pbl-v3/application');
    const preview = () => assertLearningPreview(ownerId, 'pbl-' + id, 'same', 8713, true);
    next.assessment.checks[0]!.check += '\n# New assessment';
    const third = await (await preparePublication(stageId, 3, next, second))();
    const changed = await current();
    expect(changed).toMatchObject({
      id,
      environment_id: 'same',
      project_reference: third,
      state: { position: { stageIndex: 2 }, decisionRevisions: { method: 1 } },
    });
    expect(changed!.project!.coursePackage!.bundle.files['tests/check.py']).toBe(
      next.assessment.checks[0]!.check,
    );
    expect(changed!.project!.files).toEqual(before.files);
    expect(changed!.project!.evaluations.steps!.cases[0]).toEqual(
      before.evaluations.steps!.cases[0],
    );
    expect(await preview()).toBe(purple);

    next.lesson.milestones[0]!.decisions[0]!.prompt = 'Which strategy is easiest to explain?';
    const publish = await preparePublication(stageId, 4, next, third);
    await db.query(`UPDATE pbl_v3_studies SET evaluation='{"id":"running"}' WHERE id=$1`, [id]);
    await expect(publish()).rejects.toMatchObject({ code: 'PROJECT_SANDBOX_BUSY' });
    expect(await courses.getScene(stageId, 'project')).toMatchObject({
      content: { projectV3: third },
    });
    expect(await current()).toMatchObject({
      id,
      revision: changed!.revision,
      project_reference: third,
      evaluation: { id: 'running' },
    });
    await db.query('UPDATE pbl_v3_studies SET evaluation=NULL WHERE id=$1', [id]);
    const fourth = await publish();
    const revised = await current();
    expect(revised).toMatchObject({
      id,
      environment_id: 'same',
      project_reference: fourth,
      state: { position: { stageIndex: 0 } },
    });
    expect(revised!.state.decisionRevisions).toEqual({});
    expect(revised!.project!.definition.decisions[0]!.decisionPrompt).toBe(
      next.lesson.milestones[0]!.decisions[0]!.prompt,
    );
    expect(revised!.project!.files).toEqual(before.files);
    expect(await preview()).toBe(purple);
    const history = await db.query(
      'SELECT state,report FROM pbl_v3_publication_history WHERE study_id=$1',
      [id],
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows).toContainEqual({ state, report });
  });

  it.each(['failed', 'generating'])(
    'never archives the frozen input of a %s report when the assessment changes',
    async (status) => {
      const stageId = 'unfinished-report-' + status;
      await courses.createDocument(course(stageId));
      const first = await (await preparePublication(stageId, 1, source))();
      const { id, revision } = await startStudy(await LearningStore.open(), stageId, first);
      await db.query(
        `UPDATE pbl_v3_studies SET state=jsonb_set(jsonb_set(state,'{status}','"completed"'),
          '{position,stageIndex}','3') WHERE id=$1`,
        [id],
      );
      await db.query(
        `INSERT INTO pbl_v3_reports(study_id,completion_revision,attempt,status,document)
         VALUES($1,$2,'attempt',$3,'{"title":"Frozen input"}')`,
        [id, revision, status],
      );
      const next = structuredClone(source);
      next.assessment.checks[0]!.check += '\n# Revised assessment';
      const publish = await preparePublication(stageId, 2, next, first);
      if (status === 'generating') {
        await expect(publish()).rejects.toMatchObject({ code: 'PROJECT_SANDBOX_BUSY' });
        await db.query(
          "UPDATE pbl_v3_reports SET updated_at=now()-interval '3 minutes' WHERE study_id=$1",
          [id],
        );
      }
      await publish();
      const history = await db.query(
        'SELECT report FROM pbl_v3_publication_history WHERE study_id=$1',
        [id],
      );
      expect(history.rows).toEqual([{ report: null }]);
    },
  );

  it('keeps superseded answers, tests and archived roles out of new reports', async () => {
    const stageId = 'report-edits';
    await courses.createDocument(course(stageId));
    const studies = await LearningStore.open();
    const first = await (await preparePublication(stageId, 1, source))();
    const { id, state } = await startStudy(studies, stageId, first);
    const { learningEvidence } = await import('@/lib/server/pbl-v3/report');
    const evidence = async () => {
      // Asset resolution needs a separate transaction. Hydrate before taking
      // the report snapshot on the fixture's only PGlite connection.
      const row = await studies.get(id, ownerId);
      const get = vi.spyOn(LearningStore.prototype, 'get').mockResolvedValueOnce(row);
      try {
        return await learningEvidence(
          { ownerId, kind: 'user', assurance: 'verified', roles: new Set() },
          id,
        );
      } finally {
        get.mockRestore();
      }
    };
    const addEvent = async (event: object) => {
      await db.query('INSERT INTO pbl_v3_events(study_id,sequence,event) VALUES($1,$2,$3)', [
        id,
        ++state.lastSequence,
        JSON.stringify(event),
      ]);
      await db.query(
        "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{lastSequence}',$2) WHERE id=$1",
        [id, JSON.stringify(state.lastSequence)],
      );
    };
    const answer = {
      type: 'decision.recorded',
      decisionId: 'method',
      milestoneId: 'steps',
      chosen: 'Previous answer',
    };
    await addEvent(answer);
    await addEvent({
      type: 'evaluation.recorded',
      evaluation: { status: 'passed', revision: { id: 'old' } },
    });
    await addEvent({ type: 'quiz.recorded', quiz: { score: 1, total: 1, attempt: 1 } });
    await db.query(
      `INSERT INTO pbl_v3_evidence(study_id,stage_index,kind,actor,detail) VALUES
      ($1,2,'file-edit','learner','{"path":"blocks.py"}'), ($1,3,'artifact','mentor','{"artifactKind":"final"}')`,
      [id],
    );
    await db.query(
      "INSERT INTO agent_sessions(id,owner_id,prompt,stage_id,status) VALUES('old-discussion',$1,'Discuss',$2,'succeeded')",
      [ownerId, stageId],
    );
    await db.query(
      "INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key) VALUES('old-discussion',$1,'discussion','steps','steps:0')",
      [id],
    );
    await db.query(`INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data)
      VALUES('old-discussion',1,1,1,'user_message','{"text":"Previous discussion"}')`);
    expect((await evidence()).facts).toMatchObject({
      decisions: 1,
      testRuns: 1,
      quizAttempts: 1,
      fileEdits: 1,
      learnerTurns: 1,
    });
    const next = structuredClone(source);
    next.assessment.checks[0]!.check += '\n# Different checks';
    const second = await (await preparePublication(stageId, 2, next, first))();
    const tested = await evidence();
    expect(tested.facts).toMatchObject({
      decisions: 1,
      testRuns: 0,
      quizAttempts: 0,
      fileEdits: 1,
      learnerTurns: 1,
    });
    expect(tested.evidence.map((e) => e.kind)).toEqual(['decision.recorded', 'file-edit']);
    next.lesson.milestones[0]!.decisions[0]!.prompt = 'Choose a new method.';
    await (
      await preparePublication(stageId, 3, next, second)
    )();
    await addEvent({ ...answer, chosen: 'New answer' });
    const revised = await evidence();
    expect(revised.facts).toMatchObject({
      decisions: 1,
      decisionChanges: 0,
      fileEdits: 0,
      learnerTurns: 0,
    });
    expect(revised.conversations).toEqual([]);
    expect(revised.evidence).toMatchObject([
      {
        decisionContext: { question: 'Choose a new method.' },
        learnerText: { answer: 'New answer' },
      },
    ]);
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
    const studies = await LearningStore.open();
    const open = (projectRef: PBLV3Reference) => startStudy(studies, stageId, projectRef);
    const current = () => studies.findForScene(ownerId, stageId, 'project');
    const original = await open(ref);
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
    expect((await current())?.id).toBe(original.id);
    expect(await replace()).toBe(true);
    // Changing private proof metadata cannot invalidate learner work.
    expect(await current()).toMatchObject({ id: original.id, project_reference: ref });
    expect((await studies.get(original.id, ownerId)).project_reference).toEqual(ref);
    expect(await studies.findForScene('other', stageId, 'project')).toBeNull();
    // Using the same packages on another page does not make it an authored publication.
    await courses.putScene(stageId, page(stageId, ref, 2, 'import'));
    const imported = await studies.create(
      {
        ownerId,
        stageId,
        sceneId: 'import',
        projectId: ref.id,
        version: ref.version,
        projectRef: ref,
      },
      startOrchestration(
        (await resolveProject(ownerId, stageId, ref, undefined, 'import')).definition,
      ),
    );
    await courses.putScene(stageId, page(stageId, replacement, 2, 'import'));
    expect((await studies.findForScene(ownerId, stageId, 'import'))?.id).toBe(imported.id);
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
    // Ordinary updates still refuse to rewrite an older document.
    await expect(courses.mutateScene(stageId, v2.id, () => v2)).rejects.toBeInstanceOf(
      DocumentVersionError,
    );
    expect(await storedVersion()).toBe('0.2.0');
    expect(await courses.loadDocument(stageId)).toEqual(before);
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

  it('requires a live course and rejects a lost workbench lease before changing a draft', async () => {
    const scope = { ownerId, stageId: 'workbench-lease', order: 1 };
    await expect(readDraft(scope)).rejects.toThrow(DraftConflict);
    await expect(saveDraft(scope, 0, source)).rejects.toThrow(DraftConflict);
    await courses.createDocument(course(scope.stageId));
    const fence = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('Lease lost'));
    await saveDraft({ ...scope, fence }, 0, source);
    await expect(saveDraft({ ...scope, fence }, 1, source)).rejects.toThrow('Lease lost');
    await expect(markVerified({ ...scope, fence }, 1)).rejects.toThrow('Lease lost');
    expect(await readDraft(scope)).toEqual({ revision: 1, source, verified: false });
  });

  it('forwards unpublished workbench drafts on claim and removes them at tombstone', async () => {
    const anonymous = 'anon:0b5a3f4e-8c1d-4e2f-9a3b-1c2d3e4f5a6b';
    const original = await getOwnerScopedDocumentStore(anonymous);
    const scope = { ownerId: anonymous, stageId: 'pending', order: 1 };
    await original.createDocument(course(scope.stageId));
    await saveDraft(scope, 0, source);
    await claimOwner(anonymous, ownerId);
    expect((await readDraft(scope)).source).toEqual(source);
    expect((await readDraft({ ...scope, ownerId })).source).toEqual(source);
    await courses.deleteDocument(scope.stageId);
    expect(await hasPendingDraft(scope)).toBe(false);
    await expect(saveDraft(scope, 1, source)).rejects.toThrow(DraftConflict);
  });
});
