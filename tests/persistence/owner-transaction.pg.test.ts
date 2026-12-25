/**
 * The write transaction every course and folder write of an owner runs in, on
 * a real PostgreSQL: what runs after its commit, how it waits for a claim of
 * its owner, and that a deletion, a generation run and a claim that meet on
 * one course never deadlock.
 */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ensureGenerationRunSchema } from '@/lib/persistence/generation-runs';
import {
  claimOwner,
  registerClaimParticipant,
  resetClaimParticipantsForTests,
} from '@/lib/persistence/owner-claims';
import { isOwnerRetiredError } from '@/lib/persistence/owner-merges';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  appendRunScene,
  completeRunCourse,
  createRunCourse,
} from '@/lib/server/generation/run/document';
import {
  claimNextGenerationRun,
  commitGenerationRunIn,
  createGenerationRun,
  generateRunId,
  resetGenerationRunSchemaForTests,
} from '@/lib/server/generation/run/store';
import type { Scene, Stage } from '@/lib/types/stage';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = 'openmaic_owner_transaction_test';
const visitor = () => `anon:${randomUUID()}`;
const account = () => `user:${randomUUID()}`;

const scene = (stageId: string, id: string, order: number) =>
  ({
    id,
    stageId,
    type: 'quiz',
    title: id,
    order,
    content: { type: 'quiz', questions: [] },
  }) as unknown as Scene;

const stage = (id: string) => ({ id, name: 'Course', createdAt: 1, updatedAt: 1 }) as Stage;

/** SQLSTATEs of a deadlock victim and of a lock wait that ran out, however wrapped. */
function lockFailure(error: unknown): string | undefined {
  for (let at = error; at && typeof at === 'object'; at = (at as { cause?: unknown }).cause) {
    const { code } = at as { code?: unknown };
    if (code === '40P01' || code === '55P03') return code;
  }
  return undefined;
}

describe.skipIf(!contractUrl)('owner write transactions on PostgreSQL', () => {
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
      max: 20,
    });
    const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=owner-transaction`;
    process.env.DATABASE_URL = databaseUrl;
    process.env.ASSET_S3_BUCKET = '';
    resetGenerationRunSchemaForTests();
    await getServerPersistenceProvider(databaseUrl, () => pool);
    await ensureGenerationRunSchema(pool);
  });

  afterEach(() => resetClaimParticipantsForTests());

  afterAll(async () => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetGenerationRunSchemaForTests();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  async function createCourse(ownerId: string): Promise<string> {
    const id = `course-${randomUUID()}`;
    const store = await getOwnerScopedDocumentStore(ownerId);
    await store.saveDocument({ stage: stage(id), scenes: [scene(id, 'page-1', 1)] });
    return id;
  }

  const folderOf = async (courseId: string) =>
    (
      await pool.query<{ folder_id: string | null }>(
        'SELECT folder_id FROM document_stages WHERE id = $1',
        [courseId],
      )
    ).rows[0]!.folder_id;

  describe('afterCommit', () => {
    it('runs tasks in order once the write is visible, past one that fails', async () => {
      const ownerId = visitor();
      const seen: string[] = [];
      let done!: () => void;
      const settled = new Promise<void>((resolve) => (done = resolve));
      await withOwnerTransaction({ source: 'background', ownerId }, async (tx) => {
        await tx.db.query(
          `INSERT INTO document_folders
             (owner_id, id, name, normalized_name, folder_order, created_at, updated_at)
           VALUES ($1, 'folder-1', 'One', 'one', 0, 1, 1)`,
          [ownerId],
        );
        tx.afterCommit(async () => {
          const { rows } = await pool.query('SELECT 1 FROM document_folders WHERE owner_id = $1', [
            ownerId,
          ]);
          seen.push(`first saw ${rows.length}`);
        });
        tx.afterCommit(() => {
          throw new Error('a listener failed');
        });
        tx.afterCommit(() => {
          seen.push('third');
          done();
        });
        expect(seen).toEqual([]);
      });
      await settled;
      expect(seen).toEqual(['first saw 1', 'third']);
    });

    it('drops the tasks of a transaction that rolled back', async () => {
      const ran: string[] = [];
      await expect(
        withOwnerTransaction({ source: 'background', ownerId: visitor() }, async (tx) => {
          tx.afterCommit(() => void ran.push('ran'));
          throw new Error('refused');
        }),
      ).rejects.toThrow('refused');
      // COMMIT itself failing: a deferred constraint is checked there.
      await pool.query(
        `CREATE TABLE IF NOT EXISTS commit_probe
           (id INT PRIMARY KEY, parent INT REFERENCES commit_probe DEFERRABLE INITIALLY DEFERRED)`,
      );
      await expect(
        withOwnerTransaction({ source: 'background', ownerId: visitor() }, async (tx) => {
          await tx.db.query('INSERT INTO commit_probe VALUES (1, 2)');
          tx.afterCommit(() => void ran.push('ran'));
        }),
      ).rejects.toMatchObject({ code: '23503' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ran).toEqual([]);
    });
  });

  it('does not file a deleted, missing or foreign course', async () => {
    const ownerId = visitor();
    const store = await getOwnerScopedDocumentStore(ownerId);
    await store.createFolder('folder-1', 'One');
    const live = await createCourse(ownerId);
    const deleted = await createCourse(ownerId);
    const foreign = await createCourse(visitor());
    await store.deleteDocument(deleted);

    await expect(store.setStageFolder(live, 'folder-1')).resolves.toBe(true);
    await expect(store.setStageFolder(live, 'folder-unknown')).resolves.toBe(false);
    for (const id of [deleted, foreign, 'course-missing', 'course-\u0000']) {
      await expect(store.setStageFolder(id, 'folder-1')).resolves.toBe(false);
    }
    // Unfiling stays idempotent: such a course is in no folder of this owner.
    for (const id of [deleted, foreign, 'course-missing']) {
      await expect(store.setStageFolder(id, null)).resolves.toBe(true);
    }
    expect(await folderOf(live)).toBe('folder-1');
    expect(await folderOf(deleted)).toBeNull();
    expect(await folderOf(foreign)).toBeNull();
  });

  it('orders filing a course and changing a folder against a claim of the owner', async () => {
    const from = visitor();
    const to = account();
    const store = await getOwnerScopedDocumentStore(from);
    await store.createFolder('folder-1', 'One');
    await store.createFolder('folder-2', 'Two');
    const course = await createCourse(from);

    let reached!: () => void;
    let open!: () => void;
    const parked = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    registerClaimParticipant({
      name: 'test-gate',
      order: 1000,
      rekey: async () => {
        reached();
        await gate;
      },
    });
    const claim = claimOwner(from, to);
    await parked;

    let settled = 0;
    const writes = [
      store.setStageFolder(course, 'folder-1'),
      store.setStageFolder(course, null),
      store.renameFolder('folder-1', 'Renamed'),
      store.deleteFolder('folder-2', 'ungroup'),
    ].map((write) =>
      write
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => (settled += 1)),
    );
    await expect
      .poll(async () => {
        const { rows } = await admin.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND mode = 'ShareLock' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        return rows[0]!.n;
      })
      .toBe(writes.length);
    expect(settled).toBe(0);
    open();

    await expect(claim).resolves.toMatchObject({ status: 'claimed' });
    for (const error of await Promise.all(writes)) expect(isOwnerRetiredError(error)).toBe(true);
    const folders = await (await getOwnerScopedDocumentStore(to)).listFolders();
    expect(folders.map((folder) => folder.name)).toEqual(['One', 'Two']);
    expect(await folderOf(course)).toBeNull();
  });

  it('deletes, generates and claims one course at once without a deadlock', async () => {
    const ROUNDS = 12;
    const unexpected: unknown[] = [];
    const outcomes = { deletedByVisitor: 0, deletedByAccount: 0, claimed: 0 };

    for (let round = 0; round < ROUNDS; round += 1) {
      const from = visitor();
      const to = account();
      const courseId = `course-${randomUUID()}`;
      const { id: runId } = await createGenerationRun(
        from,
        {
          requirement: 'Teach photosynthesis',
          materialIds: [],
          interactive: false,
          taskEngine: false,
          agents: { mode: 'auto' },
          outlineReview: 'auto',
        },
        { id: generateRunId(), maxActiveRunsPerOwner: 50, maxWaitingRunsPerOwner: 50 },
      );
      const { lease } = (await claimNextGenerationRun('worker', {
        leaseTtlMs: 60_000,
        maxTakeovers: 3,
        runId,
      }))!;
      await createRunCourse({
        ownerId: from,
        lease,
        stage: stage(courseId),
        outlines: [],
        firstScene: scene(courseId, 'page-1', 1),
        inTransaction: async (tx) => {
          await commitGenerationRunIn(tx, lease, { patch: { stageId: courseId } });
        },
      });
      const visitorStore = await getOwnerScopedDocumentStore(from);
      const accountStore = await getOwnerScopedDocumentStore(to);
      await visitorStore.createFolder('folder-1', 'One');

      const generate = async () => {
        for (let page = 2; page <= 4; page += 1) {
          await appendRunScene({
            ownerId: from,
            lease,
            stageId: courseId,
            scene: scene(courseId, `page-${page}`, page),
            inTransaction: async (tx) => {
              await commitGenerationRunIn(tx, lease, { patch: { scenesCompleted: page } });
            },
          });
        }
        await completeRunCourse({
          ownerId: from,
          lease,
          stageId: courseId,
          commit: async (tx) => {
            await commitGenerationRunIn(tx, lease, {
              patch: { state: 'completed', step: null, releaseLease: true },
            });
          },
        });
      };
      // Spread the start of each side over the run's writes, a different way each round.
      const after = (steps: number) =>
        new Promise((resolve) => setTimeout(resolve, ((round * steps) % 7) * 3));
      const deletion = after(1)
        .then(() => visitorStore.deleteDocument(courseId))
        .then(() => void (outcomes.deletedByVisitor += 1))
        .catch(async (error: unknown) => {
          if (!isOwnerRetiredError(error)) throw error;
          await accountStore.deleteDocument(courseId);
          outcomes.deletedByAccount += 1;
        });
      const filing = after(3)
        .then(() => visitorStore.setStageFolder(courseId, 'folder-1'))
        .catch((error: unknown) => {
          if (!isOwnerRetiredError(error)) throw error;
        });
      const claim = after(2)
        .then(() => claimOwner(from, to))
        .then(() => void (outcomes.claimed += 1));
      const [generated, ...others] = await Promise.allSettled([
        generate(),
        deletion,
        filing,
        claim,
      ]);
      // The run loses its lease, or finds its course gone, once the deletion lands.
      if (generated!.status === 'rejected') {
        expect(lockFailure(generated!.reason)).toBeUndefined();
        expect((generated!.reason as Error).name).toMatch(
          /RunCourseDeletedError|GenerationRunLeaseLostError/,
        );
      }
      for (const result of others) {
        if (result.status === 'rejected') unexpected.push(result.reason);
      }

      const { rows } = await pool.query(
        `SELECT m.owner_id, m.deleted_at IS NOT NULL AS deleted, d.folder_id, r.state
           FROM stage_meta m JOIN document_stages d ON d.id = m.stage_id
           JOIN generation_runs r ON r.stage_id = m.stage_id
          WHERE m.stage_id = $1`,
        [courseId],
      );
      expect(rows).toEqual([
        {
          owner_id: to,
          deleted: true,
          folder_id: null,
          state: expect.stringMatching(/^(ended|completed)$/),
        },
      ]);
    }
    expect(unexpected).toEqual([]);
    expect(outcomes.claimed).toBe(ROUNDS);
    expect(outcomes.deletedByVisitor + outcomes.deletedByAccount).toBe(ROUNDS);
  }, 60_000);
});
