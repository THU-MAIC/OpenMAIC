/**
 * What the user saves while an agent tool works on the same course stays.
 *
 * The tools read the course, call a model or parse a file for seconds to
 * minutes, and write. Each test saves something as the user in that gap, on the
 * real owner-bound store, and reads the course back.
 */
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { withPlainJsonDocumentWrites } from '@/lib/document-store/plain-json-store';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { CourseDocument, CourseStore } from '@/lib/server/agent-runtime/course-tools';
import { buildDslCourseToolset } from '@/lib/server/agent-runtime/course-tools';
import { buildGenerationTools } from '@/lib/server/agent-runtime/generation-tools';
import { buildImportPptxTool, PPTX_MIME } from '@/lib/server/agent-runtime/import-pptx';
import type { Scene } from '@/lib/types/stage';

import { pptxWithMedia } from '../helpers/pptx';

const contractUrl = process.env.PG_CONTRACT_URL;
if (process.env.STORAGE_PG_CONTRACT_REQUIRED === '1' && !contractUrl) {
  throw new Error('concurrent user edits: STORAGE_PG_CONTRACT_REQUIRED=1 requires PG_CONTRACT_URL');
}

const OWNER = 'anon:33333333-3333-4333-8333-333333333333';
const SCHEMA = 'openmaic_concurrent_user_edits_test';
const STAGE = 'stage-concurrent';

const slide = (id: string, order: number, title = `Page ${id}`): Scene =>
  ({
    id,
    stageId: STAGE,
    order,
    title,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#fff',
          themeColors: ['#2463eb'],
          fontColor: '#111',
          fontName: 'Inter',
        },
        elements: [],
      },
    },
    actions: [{ id: `speech-${id}`, type: 'speech', text: `Hello ${id}` }],
  }) as unknown as Scene;

describe.skipIf(!contractUrl)('agent tools while the user edits the course', () => {
  let admin: Pool;
  let pool: Pool;
  let previousDatabaseUrl: string | undefined;

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${SCHEMA}` });
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = contractUrl;
    await getServerPersistenceProvider(contractUrl!, () => pool);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE stage_meta, document_stages CASCADE');
    await store().saveDocument({
      stage: { id: STAGE, name: 'Plants', createdAt: 1, updatedAt: 1 },
      scenes: [slide('a', 1), slide('b', 2), slide('c', 3)],
      outline: { outlines: [], generationComplete: false, createdAt: 1, updatedAt: 1 },
    } as unknown as CourseDocument);
  });
  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  const store = () =>
    withPlainJsonDocumentWrites(
      createOwnerBoundDocumentStore({
        pool,
        ownerId: OWNER,
        validateScene: validateAppScene,
        validateStage: validateAppStage,
      }) as never,
    ) as unknown as CourseStore;

  /** The user, in another connection: saves pages, removes one, renames the course. */
  const user = {
    save: (scene: Scene) => store().putScene(STAGE, scene),
    remove: (sceneId: string) => store().deleteScene(STAGE, sceneId),
    rename: async (name: string) => {
      const { stage } = (await store().loadDocument(STAGE))!;
      await store().putStage(STAGE, { ...stage, name });
    },
  };

  const stored = async () => {
    const document = (await store().loadDocument(STAGE))!;
    const scenes = [...document.scenes].sort((x, y) => x.order - y.order);
    return {
      name: document.stage.name,
      ids: scenes.map(({ id }) => id),
      byId: Object.fromEntries(scenes.map((scene) => [scene.id, scene])),
    };
  };

  const deps = (extra: Record<string, unknown>) =>
    ({
      stageAccess: async () => ({ kind: 'owned' as const }),
      store: store(),
      ownerId: OWNER,
      sessionId: 'session-1',
      onCheckpoint: vi.fn(),
      synthesizeTts: vi.fn(async () => ({
        available: true,
        changed: false,
        generated: 0,
        skipped: 0,
        failed: [],
      })),
      ...extra,
    }) as never;

  const run = (tools: AgentTool<never, never>[], name: string, params: Record<string, unknown>) =>
    tools
      .find((tool) => tool.name === name)!
      .execute('call', { stageId: STAGE, ...params } as never);

  it('imports a PowerPoint next to what the user did meanwhile', async () => {
    const bytes = await pptxWithMedia();
    const tool = buildImportPptxTool(
      deps({
        resolveMaterial: async () => ({
          id: 'mat_1',
          kind: 'source',
          title: 'deck.pptx',
          read: async () => {
            await user.save(slide('a', 1, 'By the user'));
            await user.remove('b');
            await user.save(slide('new', 4));
            await user.rename('Trees');
            return { bytes, mime: PPTX_MIME };
          },
        }),
      }),
    );
    const response = await tool.execute('call', { stageId: STAGE, materialId: 'mat_1' });
    expect(response.details).toMatchObject({ pages: 3 });
    const course = await stored();
    expect(course.name).toBe('Trees');
    expect(course.ids.slice(0, 3)).toEqual(['a', 'c', 'new']);
    expect(course.ids).toHaveLength(6);
    expect(course.byId.a!.title).toBe('By the user');
    // The import completes the course, also where the library reads it.
    const meta = await pool.query(
      'SELECT generation_complete FROM stage_meta WHERE stage_id = $1',
      [STAGE],
    );
    expect(meta.rows).toEqual([{ generation_complete: true }]);
  }, 60_000);

  const generateActions = (meanwhile: () => Promise<unknown>) =>
    run(
      buildGenerationTools(
        deps({
          generateActions: async () => {
            await meanwhile();
            return [{ id: 'speech-new', type: 'speech', text: 'By the agent' }];
          },
        }),
      ),
      'generate_actions',
      { sceneId: 'a' },
    );

  it('writes new actions into the page as the user has it now', async () => {
    const response = await generateActions(() => user.save(slide('a', 1, 'By the user')));
    expect(response).not.toMatchObject({ isError: true });
    const { byId } = await stored();
    expect(byId.a!.title).toBe('By the user');
    expect(byId.a!.actions).toMatchObject([{ text: 'By the agent' }]);
  });

  it('brings a course of an older format up to date with the page it writes', async () => {
    await pool.query(
      `UPDATE document_stages SET data = jsonb_set(data, '{dslVersion}', '"0.2.0"') WHERE id = $1`,
      [STAGE],
    );
    const response = await generateActions(async () => undefined);
    expect(response).not.toMatchObject({ isError: true });
    const { ids, byId } = await stored();
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(byId.a!.actions).toMatchObject([{ text: 'By the agent' }]);
    // The next page is written on its own again.
    await user.save(slide('b', 2, 'By the user'));
    expect((await stored()).byId.b!.title).toBe('By the user');
  });

  it('keeps the narration the user wrote while new actions were made', async () => {
    const mine = { ...slide('a', 1), actions: [{ id: 'mine', type: 'speech', text: 'Mine' }] };
    const response = await generateActions(() => user.save(mine as unknown as Scene));
    expect(response).toMatchObject({ isError: true, details: { error: 'scene-changed' } });
    expect((await stored()).byId.a!.actions).toMatchObject([{ text: 'Mine' }]);
  });

  it('does not bring back a page the user deleted meanwhile', async () => {
    const response = await generateActions(() => user.remove('a'));
    expect(response).toMatchObject({ isError: true });
    expect((await stored()).ids).toEqual(['b', 'c']);
  });

  const regenerate = (meanwhile: () => Promise<unknown>) =>
    run(
      buildGenerationTools(
        deps({
          aiCall: async () => {
            await meanwhile();
            return '<!doctype html><html><body><p>By the agent</p></body></html>';
          },
          generateActions: async () => [{ id: 'speech-new', type: 'speech', text: 'By the agent' }],
        }),
      ),
      'generate_scene',
      { order: 1, title: 'By the agent', type: 'interactive', brief: 'Explore' },
    );

  it('makes a page again where the user moved it', async () => {
    const response = await regenerate(async () => {
      await user.save(slide('b', 1));
      await user.save(slide('a', 2));
    });
    expect(response).not.toMatchObject({ isError: true });
    const { ids, byId } = await stored();
    expect(ids).toEqual(['b', 'a', 'c']);
    expect(byId.a).toMatchObject({ title: 'By the agent', type: 'interactive' });
  });

  it('does not make a page again over what the user changed in it meanwhile', async () => {
    const response = await regenerate(() => user.save(slide('a', 1, 'By the user')));
    expect(response).toMatchObject({ isError: true, details: { error: 'scene-changed' } });
    expect((await stored()).byId.a).toMatchObject({ title: 'By the user', type: 'slide' });
  });

  it('changes the order of a course without putting old pages back', async () => {
    // Read before the user saved, written after: the store answers late.
    const late = store();
    const load = late.loadDocument.bind(late);
    late.loadDocument = async (stageId) => {
      const document = await load(stageId);
      late.loadDocument = load;
      await user.save(slide('c', 3, 'By the user'));
      return document;
    };
    const response = await run(buildDslCourseToolset(deps({ store: late })), 'edit_deck', {
      op: 'delete',
      order: 2,
    });
    expect(response).not.toMatchObject({ isError: true });
    const { ids, byId } = await stored();
    expect(ids).toEqual(['a', 'c']);
    expect(byId.c!.title).toBe('By the user');
  });
});
