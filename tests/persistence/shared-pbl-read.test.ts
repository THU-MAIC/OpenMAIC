import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { emptyAssessment } from '@/lib/pbl/v2/operations/kernel/proficiency';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import type { AppScene } from '@/lib/types/stage';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { saveCourseAs } from '../helpers/owner-courses';

class PGlitePool {
  constructor(readonly db: PGlite) {}

  query(text: string, params?: unknown[]) {
    return this.db.query(text, params);
  }

  async connect() {
    return {
      query: (text: string, params?: unknown[]) => this.db.query(text, params),
      release() {},
    };
  }

  on() {}

  async end() {
    await this.db.close();
  }
}

const AUTHOR = '11111111-1111-4111-8111-111111111111';
const VIEWER = '22222222-2222-4222-8222-222222222222';
const NOW = 1_800_000_000_000;

function makeLegacyV2Project(): PBLProjectV2 {
  return {
    uiPhase: 'workspace',
    title: 'Shared PBL v2 Project',
    description: 'Practice building a small data pipeline.',
    learningObjective: 'Design a clean pipeline.',
    gains: ['Pipeline decomposition'],
    proficiency: 'intermediate',
    proficiencyAssessment: emptyAssessment(),
    language: 'en-US',
    tags: ['data'],
    status: 'active',
    roles: [{ id: 'role-i', type: 'instructor', name: 'Instructor' }],
    milestones: [
      {
        id: 'ms-1',
        title: 'Stage 1',
        status: 'completed',
        order: 0,
        internalAssessment: { performance: 'solid' },
        microtasks: [
          {
            id: 'mt-1',
            title: 'Task 1',
            description: 'Inspect the schema',
            status: 'completed',
            assignee: 'user',
            hints: ['Check column types'],
            order: 0,
            internalAssessment: { performance: 'strong' },
            completionReason: 'completed by author',
            engagement: { learnerTurnCount: 2, errorCount: 0 },
          },
        ],
      },
      {
        id: 'ms-2',
        title: 'Stage 2',
        status: 'active',
        order: 1,
        microtasks: [
          {
            id: 'mt-2',
            title: 'Task 2',
            description: 'Aggregate metrics',
            status: 'in_progress',
            assignee: 'user',
            hints: [],
            order: 0,
          },
        ],
      },
    ],
    submissions: [
      {
        id: 'sub-1',
        microtaskId: 'mt-1',
        milestoneId: 'ms-1',
        kind: 'text',
        content: 'Author private submission',
        createdAt: '2026-05-29T00:01:00.000Z',
      },
    ],
    evaluations: [
      {
        id: 'eval-1',
        kind: 'task',
        microtaskId: 'mt-1',
        milestoneId: 'ms-1',
        feedback: 'Author private feedback',
        strengths: ['Clear'],
        improvements: [],
        createdAt: '2026-05-29T00:02:00.000Z',
      },
    ],
    threads: [
      {
        agentId: 'role-i',
        messages: [
          {
            id: 'msg-1',
            roleType: 'user',
            content: 'Author private message',
            ts: '2026-05-29T00:00:01.000Z',
          },
        ],
      },
    ],
    engagementEvents: [
      {
        id: 'eng-1',
        kind: 'learner_turn',
        microtaskId: 'mt-1',
        milestoneId: 'ms-1',
        ts: '2026-05-29T00:00:01.000Z',
      },
    ],
    runtimeEvents: [
      {
        id: 'rt-1',
        kind: 'status_changed',
        actorType: 'user',
        entityType: 'ui_phase',
        entityId: 'project',
        from: 'hero',
        to: 'workspace',
        ts: '2026-05-29T00:00:01.000Z',
      },
    ],
    runtimeResetEpoch: 1,
    pendingHandover: {
      completedMilestoneId: 'ms-1',
      completedMilestoneTitle: 'Stage 1',
      nextMilestoneId: 'ms-2',
      nextMilestoneTitle: 'Stage 2',
    },
    pendingTaskCompletion: {
      microtaskId: 'mt-2',
      milestoneId: 'ms-2',
      reason: 'ready',
      createdAt: '2026-05-29T00:03:00.000Z',
    },
    createdAt: '2026-05-29T00:00:00.000Z',
    updatedAt: '2026-05-29T00:00:00.000Z',
  };
}

describe('shared PBL course reads on the persistence HTTP endpoint', () => {
  let pool: PGlitePool;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', `postgres://shared-pbl-${randomUUID()}`);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    const db = new PGlite();
    await db.waitReady;
    pool = new PGlitePool(db);
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
  });

  afterEach(async () => {
    await pool.end();
    vi.unstubAllEnvs();
  });

  const author = { cookie: `anonymous_id=${AUTHOR}` };

  async function request(cookie: string, method: string, path: string): Promise<Response> {
    const { handlePersistenceRequest } = await import('@/app/api/persistence/[...path]/route');
    return handlePersistenceRequest(
      new Request(`http://localhost/api/persistence${path}`, {
        method,
        headers: { cookie: `anonymous_id=${cookie}` },
      }),
      { poolFactory: () => pool as never },
    );
  }

  it('serves stripped legacy PBL v2 and v1 scenes to non-owners with HTTP 200', async () => {
    const stageId = `shared-pbl-${randomUUID()}`;
    const v2Scene: AppScene = {
      id: 'scene-pbl-v2',
      stageId,
      type: 'pbl',
      title: 'Legacy PBL v2 page',
      order: 0,
      content: {
        type: 'pbl',
        projectV2: makeLegacyV2Project(),
      },
      actions: [],
      createdAt: NOW,
      updatedAt: NOW,
    };

    const legacyV1Scene = structuredClone(legacyPBLSceneFixture);
    legacyV1Scene.id = 'scene-pbl-v1';
    legacyV1Scene.stageId = stageId;
    legacyV1Scene.order = 1;
    if (legacyV1Scene.content.type === 'pbl' && legacyV1Scene.content.projectConfig) {
      // Leave both description and notes empty to cover optional milestone fields on v1 upgrade.
      legacyV1Scene.content.projectConfig.issueboard.issues[1]!.description = '';
      legacyV1Scene.content.projectConfig.issueboard.issues[1]!.notes = '';
    }

    await saveCourseAs(author, {
      stage: { id: stageId, name: 'Public PBL Course', createdAt: NOW, updatedAt: NOW },
      scenes: [v2Scene, legacyV1Scene],
      outline: {
        outlines: [],
        requirement: 'pbl',
        generationComplete: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
    });

    // Non-owner/guest reads full document and individual scenes over the HTTP persistence route.
    const docResponse = await request(VIEWER, 'GET', `/documents/${stageId}`);
    expect(docResponse.status).toBe(200);
    const doc = (await docResponse.json()) as { scenes: AppScene[] };
    expect(doc.scenes).toHaveLength(2);

    const v2Response = await request(VIEWER, 'GET', `/documents/${stageId}/scenes/scene-pbl-v2`);
    expect(v2Response.status).toBe(200);
    const strippedV2 = (await v2Response.json()) as AppScene;
    expect(strippedV2.content).toMatchObject({
      type: 'pbl',
      projectV2: {
        title: 'Shared PBL v2 Project',
        uiPhase: 'hero',
        status: 'active',
        submissions: [],
        evaluations: [],
        engagementEvents: [],
        threads: [{ agentId: 'role-i', messages: [] }],
      },
    });
    if (strippedV2.content.type !== 'pbl' || !strippedV2.content.projectV2) {
      throw new Error('expected stripped PBL v2 project');
    }
    expect(strippedV2.content.projectV2.milestones[0]!.status).toBe('active');
    expect(strippedV2.content.projectV2.milestones[1]!.status).toBe('locked');
    expect(strippedV2.content.projectV2.milestones[0]!.microtasks[0]!.status).toBe('todo');

    const v1Response = await request(VIEWER, 'GET', `/documents/${stageId}/scenes/scene-pbl-v1`);
    expect(v1Response.status).toBe(200);
    const strippedV1 = (await v1Response.json()) as AppScene;
    expect(strippedV1.content).not.toHaveProperty('projectConfig');
    expect(strippedV1.content).toMatchObject({
      type: 'pbl',
      projectV2: {
        uiPhase: 'hero',
        status: 'active',
        submissions: [],
        evaluations: [],
        threads: [{ messages: [] }],
      },
    });

    // Author's own read still receives their embedded work intact.
    const ownerResponse = await request(AUTHOR, 'GET', `/documents/${stageId}/scenes/scene-pbl-v2`);
    expect(ownerResponse.status).toBe(200);
    const ownerScene = (await ownerResponse.json()) as AppScene;
    expect(ownerScene).toHaveProperty(
      'content.projectV2.submissions.0.content',
      'Author private submission',
    );
  });
});
