/**
 * Media-only generations over the Runtime's HTTP entry on PostgreSQL: the
 * images and videos of an existing course that no generation can retry. The
 * image and video services are fakes; the kernel, the run store, the course
 * document and the asset pool are real.
 */
import type { SceneLike } from '@openmaic/storage';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Value } from 'typebox/value';

import { GenerationList, GenerationSnapshot } from '@/runtime/contract';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  configureGenerationRunHooks,
  type GenerationRunHookEvent,
  type GenerationStartContext,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { executeGenerationRun } from '@/lib/server/generation/run/engine';
import type { RunStepServices } from '@/lib/server/generation/run/services';
import {
  assertCourseWritableIn,
  claimNextGenerationRun,
  createGenerationRun,
  generateRunId,
} from '@/lib/server/generation/run/store';
import type { MediaConnection } from '@/lib/server/model-config/media';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import * as modelConfig from '@/lib/server/model-config/runtime';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';

import { bootKernel, drive, fakeServices, MODEL_CONFIG, type Kernel } from './_kernel';

const IMAGE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const VIDEO = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);
const QUOTA_BYTES = 4096;
const TASK = {
  taskId: 'task-1',
  providerId: 'video',
  model: 'video-1',
  endpoint: 'https://video.example.com',
};

let serial = 0;
const next = (kind: string) => `${kind}-${(serial += 1)}`;
/** An owner no other test uses. */
const owner = () => next('user');

const ready = (providerId: string) => ({
  status: 'ready' as const,
  connection: { providerId, managed: true, origin: 'configuration' } as MediaConnection,
});

/** Media services that answer at once and count what they are asked. */
function media(overrides: Partial<RunStepServices> = {}) {
  const calls: string[] = [];
  const services = fakeServices({
    mediaConnections: async () => ({ image: ready('image'), video: ready('video') }),
    generateImage: async (_owner, { request }) => {
      calls.push(request.elementId);
      return { bytes: IMAGE, mimeType: 'image/png' };
    },
    generateVideo: async (_owner, { request, onProviderTask, resume }) => {
      calls.push(resume ? `${request.elementId}:resumed` : request.elementId);
      if (!resume) await onProviderTask(TASK);
      return { video: { bytes: VIDEO, mimeType: 'video/mp4' } };
    },
    ...overrides,
  });
  return { services, calls };
}

const box = { left: 0, top: 0, width: 100, height: 60, rotate: 0 };
const imageElement = (src: string) => ({
  id: `el-${src}`,
  type: 'image',
  ...box,
  fixedRatio: true,
  src,
});

function slide(courseId: string, id: string, order: number, elements: object[]) {
  return {
    id,
    stageId: courseId,
    type: 'slide',
    title: id,
    order,
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: {
          backgroundColor: '#fff',
          themeColors: ['#000'],
          fontColor: '#000',
          fontName: 'Inter',
        },
        elements,
      },
    },
    actions: [{ id: `speech-${id}`, type: 'speech', text: 'Hello' }],
  } as unknown as SceneLike;
}

const outline = (id: string, order: number, mediaGenerations?: object[]) => ({
  id,
  type: 'slide',
  title: id,
  description: 'Why',
  keyPoints: ['a'],
  order,
  ...(mediaGenerations ? { mediaGenerations } : {}),
});

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('media-only generations', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    // Read when the asset pool is opened.
    vi.stubEnv('ASSET_QUOTA_BYTES', String(QUOTA_BYTES));
    kernel = await bootKernel('openmaic_kernel_media_generations_test');
  });

  beforeEach(() => {
    vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '50');
    setDeploymentConfigForTests(MODEL_CONFIG);
    resetGenerationRunHooksForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
  });

  afterAll(async () => {
    setDeploymentConfigForTests();
    await kernel?.close();
  });

  /**
   * A finished course of the browser's own generation: two images and a video
   * that never arrived, and a page without media.
   */
  async function course(ownerId: string) {
    const id = next('course');
    const store = await getOwnerScopedDocumentStore(ownerId);
    const document = {
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1 },
      scenes: [
        slide(id, 'a', 1, [imageElement('gen_img_1'), imageElement('gen_img_2')]),
        slide(id, 'b', 2, [
          { ...imageElement('gen_vid_1'), type: 'video', mediaRef: 'gen_vid_1', autoplay: false },
        ]),
        slide(id, 'c', 3, []),
      ],
      outline: {
        outlines: [
          outline('a', 1, [
            { type: 'image', prompt: 'A leaf', elementId: 'gen_img_1' },
            { type: 'image', prompt: 'A root', elementId: 'gen_img_2' },
          ]),
          outline('b', 2, [{ type: 'video', prompt: 'Sunlight', elementId: 'gen_vid_1' }]),
          outline('c', 3),
        ],
        generationComplete: true,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    await store.saveDocument(document as never);
    return id;
  }

  const load = async (ownerId: string, id: string) =>
    (await (await getOwnerScopedDocumentStore(ownerId)).loadDocument(id))!;

  const elements = (document: Awaited<ReturnType<typeof load>>, scene: number) =>
    (document.scenes[scene]!.content as unknown as { canvas: { elements: { src: string }[] } })
      .canvas.elements;

  /** Replace a page's elements, as its author does in the editor. */
  async function edit(ownerId: string, id: string, scene: number, to: object[]) {
    const store = await getOwnerScopedDocumentStore(ownerId);
    const current = (await store.loadDocument(id))!.scenes[scene]!;
    const changed = structuredClone(current) as unknown as {
      content: { canvas: { elements: object[] } };
    };
    changed.content.canvas.elements = to;
    await store.putScene(id, changed as never);
  }

  const start = (ownerId: string, courseId: string, elementIds: string[], key = next('key')) =>
    kernel.as(ownerId).startMediaGeneration({
      idempotencyKey: key,
      body: { courseId, elementIds },
    });

  const mediaOf = async (ownerId: string, id: string) =>
    (await kernel.as(ownerId).getGenerationSnapshot({ id })).media;

  const runCount = async (ownerId: string) =>
    (
      await kernel.pool.query(
        'SELECT count(*)::int AS n FROM generation_runs WHERE owner_id = $1',
        [ownerId],
      )
    ).rows[0].n as number;

  const assetCount = async () =>
    (await kernel.pool.query('SELECT count(*)::int AS n FROM asset_entries')).rows[0].n as number;

  it('generates the named elements into the course and changes nothing else of it', async () => {
    const user = owner();
    const id = await course(user);
    const before = await load(user, id);

    const receipt = await start(user, id, ['gen_img_1', 'gen_vid_1'], 'first');
    expect(receipt).toEqual({
      idempotencyKey: 'first',
      duplicate: false,
      resource: { type: 'generation', id: expect.stringMatching(/^run-/) },
      seq: 4,
      state: 'completed',
    });
    const runId = receipt.resource.id;
    const queued = await kernel.as(user).getGenerationSnapshot({ id: runId });
    expect(queued).toMatchObject({
      state: 'completed',
      stageId: id,
      input: { media: { courseId: id, elementIds: ['gen_img_1', 'gen_vid_1'] } },
      media: {
        gen_img_1: { mediaType: 'image', status: 'pending' },
        gen_vid_1: { mediaType: 'video', status: 'pending' },
      },
    });
    expect(Value.Check(GenerationSnapshot, queued)).toBe(true);
    // The author goes on editing meanwhile.
    await assertCourseWritableIn(kernel.pool as never, id);

    const { services, calls } = media();
    expect(await drive(runId, services)).toBe('completed');
    expect(calls).toEqual(['gen_img_1', 'gen_vid_1']);

    const after = await load(user, id);
    const done = await mediaOf(user, runId);
    expect(elements(after, 0).map(({ src }) => src)).toEqual([
      done.gen_img_1!.assetId,
      'gen_img_2',
    ]);
    expect(elements(after, 1)[0]).toMatchObject({
      src: done.gen_vid_1!.assetId,
      mediaRef: done.gen_vid_1!.assetId,
    });
    // Put the placeholders back: the rest is as it was.
    elements(after, 0)[0]!.src = 'gen_img_1';
    Object.assign(elements(after, 1)[0]!, { src: 'gen_vid_1', mediaRef: 'gen_vid_1' });
    expect(after.scenes).toEqual(before.scenes);
    expect(after.outline).toEqual(before.outline);
    expect({ ...after.stage, updatedAt: 0 }).toEqual({ ...before.stage, updatedAt: 0 });
  });

  it('writes into a course an older version stored', async () => {
    const user = owner();
    const id = await course(user);
    await kernel.pool.query(
      `UPDATE document_stages SET data = jsonb_set(data, '{dslVersion}', '"0.1.0"') WHERE id = $1`,
      [id],
    );
    const { resource } = await start(user, id, ['gen_img_1']);
    expect(await drive(resource.id, media().services)).toBe('completed');
    const after = await load(user, id);
    expect(elements(after, 0)[0]!.src).toMatch(/^ast_/);
    expect(after.scenes).toHaveLength(3);
  });

  it.each(['a current', 'an older'])('writes onto the whiteboard of %s course', async (age) => {
    const user = owner();
    const id = await course(user);
    const store = await getOwnerScopedDocumentStore(user);
    const { stage, scenes } = (await store.loadDocument(id))!;
    const board = structuredClone(
      (scenes[2]!.content as unknown as { canvas: { elements: object[] } }).canvas,
    );
    board.elements = [imageElement('gen_img_2')];
    await store.putStage(id, { ...stage, whiteboard: [board] } as never);
    // On the whiteboard alone.
    await edit(user, id, 0, [imageElement('gen_img_1')]);
    if (age === 'an older') {
      await kernel.pool.query(
        `UPDATE document_stages SET data = jsonb_set(data, '{dslVersion}', '"0.1.0"') WHERE id = $1`,
        [id],
      );
    }
    const { resource } = await start(user, id, ['gen_img_2']);
    expect(await drive(resource.id, media().services)).toBe('completed');
    const { assetId, ...rest } = (await mediaOf(user, resource.id)).gen_img_2!;
    expect(rest).toMatchObject({ status: 'done' });
    const after = await load(user, id);
    expect(after.stage.whiteboard![0]!.elements).toMatchObject([{ src: assetId }]);
    expect(elements(after, 0).map(({ src }) => src)).toEqual(['gen_img_1']);
    expect(after.stage.name).toBe('Plants');
  });

  it('answers a repeated key with the generation it started, also once it is done', async () => {
    const user = owner();
    const id = await course(user);
    const receipts = await Promise.all([
      start(user, id, ['gen_img_1'], 'same'),
      start(user, id, ['gen_img_1'], 'same'),
    ]);
    expect(receipts.map(({ duplicate }) => duplicate).sort()).toEqual([false, true]);
    expect(receipts[0].resource).toEqual(receipts[1].resource);
    const { services, calls } = media();
    await drive(receipts[0].resource.id, services);
    expect(await start(user, id, ['gen_img_1'], 'same')).toMatchObject({
      duplicate: true,
      resource: receipts[0].resource,
    });
    expect(await runCount(user)).toBe(1);
    expect(calls).toEqual(['gen_img_1']);
    expect(await refusal(start(user, id, ['gen_img_2'], 'same'))).toEqual({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('never has two generations for one element', async () => {
    const user = owner();
    const id = await course(user);
    const receipts = await Promise.all([
      start(user, id, ['gen_img_1']),
      start(user, id, ['gen_img_1']),
      start(user, id, ['gen_img_1']),
    ]);
    expect(new Set(receipts.map(({ resource }) => resource.id)).size).toBe(1);
    expect(receipts.every(({ duplicate }) => !duplicate)).toBe(true);
    expect(await runCount(user)).toBe(1);

    // Another element is another generation, which leaves the first one's alone.
    const both = await start(user, id, ['gen_img_1', 'gen_img_2']);
    expect(both.resource.id).not.toBe(receipts[0]!.resource.id);
    expect(Object.keys(await mediaOf(user, both.resource.id))).toEqual(['gen_img_2']);
  });

  it('retries in the generation that failed the element, and by its own Retry', async () => {
    const user = owner();
    const id = await course(user);
    const failing = media({
      generateImage: async () => {
        throw new Error('provider down');
      },
    });
    const { resource } = await start(user, id, ['gen_img_1']);
    await drive(resource.id, failing.services);
    expect((await mediaOf(user, resource.id)).gen_img_1).toMatchObject({
      status: 'failed',
      retryable: true,
    });

    expect((await start(user, id, ['gen_img_1'])).resource).toEqual(resource);
    await drive(resource.id, failing.services);
    await kernel.as(user).retryGeneration({
      id: resource.id,
      idempotencyKey: next('key'),
      body: { media: { elementId: 'gen_img_1' } },
    });
    await drive(resource.id, media().services);
    expect((await mediaOf(user, resource.id)).gen_img_1).toMatchObject({ status: 'done' });
    expect(await runCount(user)).toBe(1);
  });

  it("uses the course's own generation, and waits for one that is still producing it", async () => {
    const user = owner();
    const id = await course(user);
    const run = await createGenerationRun(
      user,
      {
        requirement: 'Teach',
        materialIds: [],
        interactive: false,
        taskEngine: false,
        agents: { mode: 'auto' },
        outlineReview: 'auto',
      },
      { id: generateRunId(), maxActiveRunsPerOwner: 50, maxWaitingRunsPerOwner: 50 },
    );
    const failed = { mediaType: 'image', status: 'failed', message: 'provider down' };
    await kernel.pool.query(
      `INSERT INTO generation_run_steps (run_id, step_id, output) VALUES ($1, $2, $3)`,
      [run.id, 'media:gen_img_1', failed],
    );
    await kernel.pool.query(
      `UPDATE generation_runs SET state = 'generating', stage_id = $2 WHERE id = $1`,
      [run.id, id],
    );
    expect(await refusal(start(user, id, ['gen_img_2']))).toEqual({
      status: 409,
      code: 'RUN_STATE_CONFLICT',
    });
    expect((await start(user, id, ['gen_img_1'])).resource.id).toBe(run.id);
    expect((await mediaOf(user, run.id)).gen_img_1).toMatchObject({ status: 'pending' });
    expect(await runCount(user)).toBe(1);
  });

  it('refuses the course of another owner, readable by its link or not, and an unknown one', async () => {
    const user = owner();
    const id = await course(user);
    const other = owner();
    // Whoever knows the id may open the course.
    expect(await load(other, id)).toMatchObject({ stage: { id } });
    const missing = { status: 404, code: 'NOT_FOUND' };
    expect(await refusal(start(other, id, ['gen_img_1']))).toEqual(missing);
    expect(await refusal(start(user, 'no-such-course', ['gen_img_1']))).toEqual(missing);
    expect(await runCount(other)).toBe(0);

    const { resource } = await start(user, id, ['gen_img_1']);
    expect((await kernel.as(other).listGenerations({ courseId: id })).generations).toEqual([]);
    expect(await refusal(kernel.as(other).getGenerationSnapshot({ id: resource.id }))).toEqual(
      missing,
    );
  });

  it('goes on after a restart: stored work is kept and a submitted video is waited for', async () => {
    const user = owner();
    const id = await course(user);
    const { resource } = await start(user, id, ['gen_img_1', 'gen_vid_1']);

    // The first process dies while it waits for the video.
    const stop = new AbortController();
    const dying = media({
      generateVideo: async (_owner, { onProviderTask }, { signal }) => {
        await onProviderTask(TASK);
        stop.abort();
        signal!.throwIfAborted();
        throw new Error('unreachable');
      },
    });
    const claimed = await claimNextGenerationRun('worker-a', {
      leaseTtlMs: 60_000,
      maxTakeovers: 3,
      runId: resource.id,
    });
    expect(
      await executeGenerationRun(claimed!, { services: dying.services, signal: stop.signal }),
    ).toBe('interrupted');
    expect(dying.calls).toEqual(['gen_img_1']);
    expect(await mediaOf(user, resource.id)).toMatchObject({
      gen_img_1: { status: 'done' },
      gen_vid_1: { status: 'generating' },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    const taken = await claimNextGenerationRun('worker-b', {
      leaseTtlMs: 1,
      maxTakeovers: 3,
      runId: resource.id,
    });
    const { services, calls } = media();
    expect(taken).toMatchObject({ takeover: true });
    expect(
      await executeGenerationRun(taken!, { services, signal: new AbortController().signal }),
    ).toBe('completed');
    expect(calls).toEqual(['gen_vid_1:resumed']);
    expect((await mediaOf(user, resource.id)).gen_vid_1).toMatchObject({ status: 'done' });
  });

  it('says a refused prompt and a full store by their codes', async () => {
    const user = owner();
    const id = await course(user);
    const refused = await start(user, id, ['gen_img_1']);
    await drive(
      refused.resource.id,
      media({
        generateImage: async () => {
          throw new Error('OutputImageSensitiveContentDetected');
        },
      }).services,
    );
    expect((await mediaOf(user, refused.resource.id)).gen_img_1).toMatchObject({
      status: 'failed',
      errorCode: 'CONTENT_SENSITIVE',
      retryable: false,
    });
    // Asking again would only be refused again.
    expect(await refusal(start(user, id, ['gen_img_1']))).toEqual({
      status: 409,
      code: 'RUN_STATE_CONFLICT',
    });

    const assets = await assetCount();
    const full = await start(user, id, ['gen_img_2', 'gen_vid_1']);
    const { services, calls } = media({
      generateImage: async () => ({
        bytes: new Uint8Array(QUOTA_BYTES + 1),
        mimeType: 'image/png',
      }),
    });
    await drive(full.resource.id, services);
    const failure = { status: 'failed', errorCode: 'ASSET_QUOTA_EXCEEDED', retryable: true };
    // The pass stops: nothing more is paid for that could not be kept.
    expect(await mediaOf(user, full.resource.id)).toMatchObject({
      gen_img_2: failure,
      gen_vid_1: failure,
    });
    expect(calls).toEqual([]);
    expect(await assetCount()).toBe(assets);
    expect(elements(await load(user, id), 0).map(({ src }) => src)).toEqual([
      'gen_img_1',
      'gen_img_2',
    ]);
  });

  it('writes nothing for an element removed or replaced meanwhile', async () => {
    const user = owner();
    const id = await course(user);
    // Before it is generated: no provider is asked.
    const early = await start(user, id, ['gen_img_1']);
    await edit(user, id, 0, [imageElement('https://example.com/own.png')]);
    const { services, calls } = media();
    expect(await drive(early.resource.id, services)).toBe('completed');
    expect(calls).toEqual([]);

    // While it is generated: the bytes are let go of.
    const assets = await assetCount();
    const late = await start(user, id, ['gen_vid_1']);
    await drive(
      late.resource.id,
      media({
        generateVideo: async () => {
          await edit(user, id, 1, []);
          return { video: { bytes: VIDEO, mimeType: 'video/mp4' } };
        },
      }).services,
    );
    expect(await assetCount()).toBe(assets);

    const removed = { status: 'failed', errorCode: 'MEDIA_ELEMENT_REMOVED', retryable: false };
    expect((await mediaOf(user, early.resource.id)).gen_img_1).toMatchObject(removed);
    expect((await mediaOf(user, late.resource.id)).gen_vid_1).toMatchObject(removed);
    const after = await load(user, id);
    expect(elements(after, 0).map(({ src }) => src)).toEqual(['https://example.com/own.png']);
    expect(elements(after, 1)).toEqual([]);

    // An undo brings the placeholder back: it can be generated after all.
    await edit(user, id, 0, [imageElement('gen_img_1')]);
    const again = await start(user, id, ['gen_img_1']);
    await drive(again.resource.id, services);
    expect(calls).toEqual(['gen_img_1']);
  });

  it('leaves out an element that is in the course, and refuses when none is left', async () => {
    const user = owner();
    const id = await course(user);
    const { services, calls } = media();
    await drive((await start(user, id, ['gen_img_1'])).resource.id, services);

    const conflict = { status: 409, code: 'RUN_STATE_CONFLICT' };
    expect(await refusal(start(user, id, ['gen_img_1']))).toEqual(conflict);
    expect(await refusal(start(user, id, ['gen_img_9']))).toEqual(conflict);
    const rest = await start(user, id, ['gen_img_1', 'gen_img_2']);
    await drive(rest.resource.id, services);
    expect(calls).toEqual(['gen_img_1', 'gen_img_2']);
    expect(Object.keys(await mediaOf(user, rest.resource.id))).toEqual(['gen_img_2']);

    // A placeholder the outline does not ask for has no prompt.
    await edit(user, id, 2, [imageElement('gen_img_7')]);
    expect(await refusal(start(user, id, ['gen_img_7']))).toEqual(conflict);
    expect(await refusal(start(user, id, []))).toEqual({ status: 400, code: 'INVALID_REQUEST' });
    expect(await refusal(start(user, `${id}\0`, ['gen_img_2']))).toEqual({
      status: 400,
      code: 'INVALID_REQUEST',
    });
  });

  it('lists what a course still waits for, and not among the active generations', async () => {
    const user = owner();
    const client = kernel.as(user);
    const id = await course(user);
    const { resource } = await start(user, id, ['gen_img_1']);
    const listed = await client.listGenerations({ courseId: id });
    expect(listed.generations.map((run) => run.id)).toEqual([resource.id]);
    expect(Value.Check(GenerationList, listed)).toBe(true);
    expect((await client.listGenerations({})).generations).toEqual([]);

    await drive(resource.id, media().services);
    expect((await client.listGenerations({ courseId: id })).generations).toEqual([]);
  });

  it('asks only for the models of the media it generates', async () => {
    const refusing = (...slots: string[]) =>
      vi
        .spyOn(modelConfig, 'assertWorkspaceModelsAuthorized')
        .mockImplementation(async (_owner, asked) => {
          if (asked.some((slot) => slots.includes(slot))) throw new ModelAuthorizationError();
        });
    const user = owner();
    const id = await course(user);
    try {
      refusing('video', 'tts', 'course.outline', 'course.content');
      const image = await start(user, id, ['gen_img_1']);
      expect(await refusal(start(user, id, ['gen_img_2', 'gen_vid_1']))).toEqual({
        status: 403,
        code: 'PROVIDER_DISABLED',
      });
      expect(await runCount(user)).toBe(1);

      // Trying again in the generation that failed the element asks as well.
      const failing = media({
        generateImage: async () => {
          throw new Error('provider down');
        },
      });
      await drive(image.resource.id, failing.services);
      refusing('image');
      expect(await refusal(start(user, id, ['gen_img_1']))).toMatchObject({ status: 403 });
      expect((await mediaOf(user, image.resource.id)).gen_img_1).toMatchObject({
        status: 'failed',
      });
      refusing('video');
      expect((await start(user, id, ['gen_img_1'])).resource).toEqual(image.resource);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('counts against the limit until its media is settled', async () => {
    vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '1');
    const user = owner();
    const id = await course(user);
    const { resource } = await start(user, id, ['gen_img_1']);
    const limited = { status: 429, code: 'ACTIVE_RUN_LIMIT' };
    expect(await refusal(start(user, id, ['gen_img_2']))).toEqual(limited);
    expect(
      await refusal(
        kernel.as(user).startGeneration({
          idempotencyKey: next('key'),
          body: { requirement: 'Teach' },
        }),
      ),
    ).toEqual(limited);
    await drive(resource.id, media().services);
    await start(user, id, ['gen_img_2']);
  });

  it('is admitted by the host as an ordinary start is, and reported to it', async () => {
    const asked: GenerationStartContext[] = [];
    const told: GenerationRunHookEvent[] = [];
    let allow = false;
    let plan = 'pro';
    configureGenerationRunHooks({
      name: 'test-host',
      authorizeStart: async (context) => {
        asked.push(context);
        return allow
          ? { allow: true, attributes: { plan } }
          : { allow: false, status: 402, code: 'NO_CREDIT', message: 'No credit' };
      },
      onRunEvent: (event) => void told.push(event),
    });
    const user = owner();
    const id = await course(user);
    expect(await refusal(start(user, id, ['gen_img_1'], 'k'))).toEqual({
      status: 402,
      code: 'NO_CREDIT',
    });
    expect(await runCount(user)).toBe(0);
    allow = true;
    const { resource } = await start(user, id, ['gen_img_1'], 'k');
    expect(asked[1]).toMatchObject({
      runId: resource.id,
      ownerId: user,
      input: { media: { courseId: id, elementIds: ['gen_img_1'] } },
    });
    await vi.waitFor(() =>
      expect(told.map(({ type }) => type).sort()).toEqual(['completed', 'started']),
    );
    expect(told.every((event) => event.attributes.plan === 'pro')).toBe(true);

    // The host is asked about a retry in the generation that failed the element
    // too, and its refusal leaves that generation as it was.
    const down = async () => {
      throw new Error('provider down');
    };
    await drive(resource.id, media({ generateImage: down }).services);
    allow = false;
    const before = await kernel.as(user).getGenerationSnapshot({ id: resource.id });
    for (const elements of [['gen_img_1'], ['gen_img_1', 'gen_img_2']]) {
      expect(await refusal(start(user, id, elements, 'retry'))).toEqual({
        status: 402,
        code: 'NO_CREDIT',
      });
    }
    expect(await kernel.as(user).getGenerationSnapshot({ id: resource.id })).toEqual(before);
    expect(asked).toHaveLength(4);
    expect(asked[2]).toMatchObject({
      action: 'retry',
      runId: resource.id,
      media: { elementId: 'gen_img_1' },
      attributes: { plan: 'pro' },
    });

    // Once allowed, the same key retries there; its repeat does not ask again.
    allow = true;
    plan = 'max';
    for (let times = 0; times < 2; times += 1) {
      expect((await start(user, id, ['gen_img_1'], 'retry')).resource).toEqual(resource);
    }
    expect(asked).toHaveLength(5);
    expect((await mediaOf(user, resource.id)).gen_img_1).toMatchObject({ status: 'pending' });
    await drive(resource.id, media({ generateImage: down }).services);

    // Its next retry comes with a new image: one question for each.
    await start(user, id, ['gen_img_1', 'gen_img_2']);
    expect(asked.slice(5).map(({ action, attributes }) => ({ action, attributes }))).toEqual([
      { action: 'retry', attributes: { plan: 'max' } },
      { action: 'start', attributes: undefined },
    ]);
  });

  it('ends with its course', async () => {
    const user = owner();
    const id = await course(user);
    const { resource } = await start(user, id, ['gen_img_1']);
    await (await getOwnerScopedDocumentStore(user)).deleteDocument(id);
    expect(await kernel.as(user).getGenerationSnapshot({ id: resource.id })).toMatchObject({
      state: 'ended',
    });
    expect(await drive(resource.id, media().services)).toBeNull();
  });
});
