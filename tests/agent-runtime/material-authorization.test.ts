/**
 * "Allowed, then used" (`authorizeMaterial`): while the host has not allowed a
 * file, and after it refused one, no tool gives the agent the file, its text
 * or its images, and no course can use it. Each way to them is tried through
 * the production tools and readers over PGlite.
 */
import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '@/lib/logger';
import { ensureOwnerMaterialExtraction } from '@/lib/persistence/owner-material-extraction';
import { attachOwnerMaterialsToSession } from '@/lib/persistence/session-material-links';
import { buildDslCourseToolset, type CourseStore } from '@/lib/server/agent-runtime/course-tools';
import { IMPORT_PPTX_TOOL_NAME, PPTX_MIME } from '@/lib/server/agent-runtime/import-pptx';
import { buildMaterialMediaTool } from '@/lib/server/agent-runtime/material-media';
import {
  readResolvedMaterialRaw,
  resolveMaterial,
} from '@/lib/server/agent-runtime/material-resolver';
import { buildMaterialTools } from '@/lib/server/agent-runtime/material-tools';
import { buildVoiceCloneTools } from '@/lib/server/agent-runtime/voice-clone-tools';
import { configureGenerationRunHooks } from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import type { MaterialContext, MaterialDecision } from '@/lib/server/generation-run-hooks/types';
import { defaultRunStepServices } from '@/lib/server/generation/run/services';
import { runNextOwnerExtraction } from '@/lib/server/material-extraction/owner-extraction';

import {
  ACCOUNT,
  bootLibraryHarness,
  seedPoolSource,
  seedSession,
  type LibraryHarness,
} from '../persistence/_material-library-scenarios';
import { getOwnerMaterial } from '../persistence/_owner-materials';
import { PGlitePool } from '../persistence/_pglite-pool';

const SECRET = 'the tides of Saint-Malo';
const FILES = {
  notes: 'application/pdf',
  deck: PPTX_MIME,
  talk: 'audio/mpeg',
  picture: 'image/png',
} as const;
type FileId = keyof typeof FILES;

interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
}

describe('what the agent gets of a file the host has not allowed', { timeout: 30_000 }, () => {
  let db: PGlite;
  let h: LibraryHarness;
  /** What reads the files beyond the tools; never reached for a withheld one. */
  const parsePptx = vi.fn(async () => ({ pageCount: 0, slides: [] }));
  const clipAudio = vi.fn(async () => Buffer.from(''));
  let decide: (context: MaterialContext) => Promise<MaterialDecision>;
  const refusal = { allow: false, code: 'NOT_HERE', message: 'Said by the host' } as const;

  beforeEach(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    const databaseUrl = `postgres://material-authorization-${randomUUID()}`;
    vi.stubEnv('DATABASE_URL', databaseUrl);
    db = new PGlite();
    h = await bootLibraryHarness(new PGlitePool(db), databaseUrl);
    h.documentExtract.mockResolvedValue({
      metadata: { pageCount: 1 },
      blocks: [{ id: 'b1', type: 'markdown', text: SECRET }],
      assets: [],
    });
    configureGenerationRunHooks({ name: 'host', authorizeMaterial: (context) => decide(context) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await seedSession(h, 'ses-1');
    for (const [id, mime] of Object.entries(FILES)) {
      await seedPoolSource(h, id, Buffer.from(`${SECRET} in ${id}`), mime);
      await ensureOwnerMaterialExtraction(h.provider.withTransaction, ACCOUNT, id);
    }
  });
  afterEach(async () => {
    resetGenerationRunHooksForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    parsePptx.mockClear();
    clipAudio.mockClear();
    await db.close();
  });

  /** The extractor, reading the files where the upload put them. */
  const deps = () => h.deps({ readSource: undefined });

  const attach = (ids: readonly string[]) =>
    attachOwnerMaterialsToSession(h.provider, {
      sessionId: 'ses-1',
      ownerId: ACCOUNT,
      materialIds: [...ids],
    });
  const attachAll = async () =>
    expect(await attach(Object.keys(FILES))).toMatchObject({ status: 'attached' });

  async function call(
    tools: readonly { name: string; execute: (...args: never[]) => Promise<unknown> }[],
    name: string,
    args: object,
  ): Promise<ToolResult> {
    const tool = tools.find((candidate) => candidate.name === name)!;
    // The agent loop answers the model with the message of a tool that throws.
    return tool.execute('call' as never, args as never).catch((error: Error) => ({
      isError: true,
      content: [{ type: 'text', text: error.message }],
    })) as Promise<ToolResult>;
  }

  /** Every way to the files, by what it is called. */
  async function everyWay(): Promise<Record<string, ToolResult>> {
    const materials = buildMaterialTools({ sessionId: 'ses-1' });
    const course = buildDslCourseToolset({
      stageAccess: async () => ({ kind: 'owned' as const }),
      store: { loadDocument: async () => null } as unknown as CourseStore,
      sessionId: 'ses-1',
      ownerId: ACCOUNT,
      onCheckpoint: () => {},
      parsePptx,
    });
    const voice = buildVoiceCloneTools({ sessionId: 'ses-1', clipAudio });
    const media = [buildMaterialMediaTool({ sessionId: 'ses-1', ownerId: ACCOUNT })];
    const answers: Record<string, ToolResult> = {
      search_material: await call(materials, 'search_material', { query: 'tides' }),
      list_materials: await call(materials, 'list_materials', {}),
      [IMPORT_PPTX_TOOL_NAME]: await call(course, IMPORT_PPTX_TOOL_NAME, {
        stageId: 'stage-1',
        materialId: 'deck',
      }),
      clip_audio: await call(voice, 'clip_audio', { materialId: 'talk', startSec: 0, endSec: 2 }),
      use_material_media: await call(media, 'use_material_media', {
        materialId: 'picture',
        stageId: 'stage-1',
      }),
    };
    for (const id of Object.keys(FILES)) {
      answers[`read_material ${id}`] = await call(materials, 'read_material', { materialId: id });
      answers[`search_material ${id}`] = await call(materials, 'search_material', {
        materialId: id,
        query: 'tides',
      });
    }
    return answers;
  }

  /** None of them gives anything away, nor passes a file on. */
  async function expectNothing(): Promise<Record<string, ToolResult>> {
    const entries = async () => (await h.pool.query('SELECT 1 FROM asset_entries')).rows.length;
    const before = await entries();
    const answers = await everyWay();
    for (const [way, answer] of Object.entries(answers)) {
      expect(JSON.stringify(answer), way).not.toContain('Saint-Malo');
      expect(
        answer.content.every(({ type }) => type === 'text'),
        way,
      ).toBe(true);
    }
    for (const way of [
      IMPORT_PPTX_TOOL_NAME,
      'clip_audio',
      'use_material_media',
      'read_material picture',
    ]) {
      expect(answers[way]!.isError, way).toBe(true);
    }
    expect(parsePptx).not.toHaveBeenCalled();
    expect(clipAudio).not.toHaveBeenCalled();
    expect(await entries()).toBe(before);
    // What every tool that takes the original reads it with, images included.
    for (const id of Object.keys(FILES)) {
      const material = (await resolveMaterial('ses-1', id))!;
      await expect(readResolvedMaterialRaw('ses-1', material), id).rejects.toMatchObject({
        name: 'MaterialWithheldError',
      });
    }
    return answers;
  }

  const processAll = async () => {
    while (await runNextOwnerExtraction(deps())) {
      // Until the queue is empty.
    }
  };
  const failureOf = async (id: FileId) =>
    (await getOwnerMaterial(h.pool as never, ACCOUNT, id))!.extraction;

  it('attaches a file that waits for the host, and gives nothing of it', async () => {
    await attachAll();
    // Queued: nobody asked the host yet.
    const answers = await expectNothing();
    expect(answers.use_material_media!.content[0]!.text).toContain('wait_for_materials');

    // While the host looks at the file, and then at the text found in it.
    const asked: string[] = [];
    decide = async ({ materialId, stage }) => {
      asked.push(`${stage} ${materialId}`);
      await expectNothing();
      return { allow: true };
    };
    expect(await runNextOwnerExtraction(deps())).toBe(true);
    expect(asked).toEqual(['original notes', 'text notes']);
    const read = await call(buildMaterialTools({ sessionId: 'ses-1' }), 'read_material', {
      materialId: 'notes',
    });
    expect(JSON.stringify(read)).toContain('Saint-Malo');
  });

  it('gives nothing of a file that was refused after it was attached', async () => {
    await attachAll();
    decide = async () => refusal;
    await processAll();
    for (const id of Object.keys(FILES) as FileId[]) {
      expect(await failureOf(id), id).toMatchObject({ reasonCode: 'refused' });
    }
    const answers = await expectNothing();
    expect(answers.use_material_media!.content[0]!.text).toContain('cannot be used');
  });

  it('gives nothing of a file whose text was refused after it was attached', async () => {
    await attachAll();
    decide = async ({ stage }) => (stage === 'original' ? { allow: true } : refusal);
    expect(await runNextOwnerExtraction(deps())).toBe(true);
    expect(await failureOf('notes')).toMatchObject({ reasonCode: 'refused' });
    await expectNothing();
  });

  it('asks about a picture without text once, about the picture', async () => {
    const reader = {
      ...deps().providers!()[0]!,
      supportedMimeTypes: ['image/png'],
      extract: async () => ({
        metadata: { pageCount: 1, mimeType: 'image/png' },
        blocks: [],
        assets: [],
      }),
    };
    const asked: string[] = [];
    decide = async ({ materialId, stage }) => {
      asked.push(`${stage} ${materialId}`);
      return { allow: true };
    };
    while (
      await runNextOwnerExtraction(h.deps({ readSource: undefined, providers: () => [reader] }))
    ) {
      // Until the queue is empty.
    }
    expect(asked.filter((entry) => entry.endsWith('picture'))).toEqual(['original picture']);
    expect(await failureOf('picture')).toMatchObject({ status: 'done' });
  });

  it('does not attach a refused file, alone or among others', async () => {
    decide = async ({ materialId }) => (materialId === 'notes' ? refusal : { allow: true });
    await processAll();
    expect(await attach(['notes'])).toEqual({ status: 'unavailable' });
    expect(await attach(['deck', 'notes'])).toEqual({ status: 'unavailable' });
    expect(await attach(['deck'])).toMatchObject({ status: 'attached' });
  });

  it('gives a course nothing before the host allowed it, and its answer after a refusal', async () => {
    const step = () =>
      defaultRunStepServices.analyzeMaterials(ACCOUNT, ['notes'], {
        log: createLogger('material-authorization-test'),
      });
    let settled = false;
    const waiting = step().finally(() => (settled = true));
    const outcome = waiting.catch((error: unknown) => error);
    decide = async () => {
      expect(settled).toBe(false);
      return refusal;
    };
    await runNextOwnerExtraction(deps());
    expect(await outcome).toMatchObject({
      reason: 'NOT_HERE',
      message: 'Said by the host',
    });
  });

  it('gives a file that was allowed and has no text to the tools that need none', async () => {
    await attachAll();
    decide = async () => ({ allow: true });
    h.mediaExtract.mockRejectedValue(new Error('no speech recognition'));
    h.documentExtract.mockRejectedValue(new Error('no parser'));
    await processAll();
    for (let tries = 0; tries < 2; tries += 1) {
      h.clock.now += 60_000;
      await processAll();
    }
    for (const id of Object.keys(FILES) as FileId[]) {
      const material = (await resolveMaterial('ses-1', id))!;
      expect((await readResolvedMaterialRaw('ses-1', material))?.bytes.toString(), id).toContain(
        SECRET,
      );
    }
  });

  it('changes nothing without the hook', async () => {
    resetGenerationRunHooksForTests();
    await attachAll();
    const material = (await resolveMaterial('ses-1', 'picture'))!;
    expect(await readResolvedMaterialRaw('ses-1', material)).toMatchObject({
      mime: 'image/png',
    });
  });
});
