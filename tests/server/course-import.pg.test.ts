/**
 * Course imports on PostgreSQL: the `imports` resource over the Runtime's HTTP
 * entry, and the runner that turns a package into a course. Everything is
 * real, the asset bytes included (no bucket, so they are in PostgreSQL); a
 * test only holds an import at the moment it stores a file.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PBLV3Reference } from '@openmaic/dsl';

const mocks = vi.hoisted(() => ({
  /** Runs before a file is stored. */
  beforeStore: null as null | (() => Promise<void>),
  /** A host's byte store without isolated namespaces. */
  hostBytes: false,
  /** Reads a PowerPoint file instead of the parser, which is a built program of its own. */
  presentation: vi.fn(),
  documentLimit: undefined as number | undefined,
}));
vi.mock('@/lib/server/materials/upload-limits', async (importOriginal) => {
  const limits = await importOriginal<typeof import('@/lib/server/materials/upload-limits')>();
  return {
    ...limits,
    get MATERIAL_DOCUMENT_UPLOAD_LIMIT() {
      return mocks.documentLimit ?? limits.MATERIAL_DOCUMENT_UPLOAD_LIMIT;
    },
  };
});
vi.mock('@/lib/document/local-parser/run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document/local-parser/run')>()),
  importPptxLocally: mocks.presentation,
  MAX_EMBEDDED_MEDIA_BYTES: 20,
}));
vi.mock('@/lib/persistence/asset-byte-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/persistence/asset-byte-store')>();
  return {
    ...actual,
    resolveConfiguredAssetByteStore: async (
      ...args: Parameters<typeof actual.resolveConfiguredAssetByteStore>
    ) => {
      const store = await actual.resolveConfiguredAssetByteStore(...args);
      return mocks.hostBytes ? { ...store, withPrefix: undefined } : store;
    },
  };
});
vi.mock('@/lib/server/store-generated-asset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/store-generated-asset')>();
  return {
    ...actual,
    storeGeneratedAssetOrThrow: async (
      ...args: Parameters<typeof actual.storeGeneratedAssetOrThrow>
    ) => {
      await mocks.beforeStore?.();
      return actual.storeGeneratedAssetOrThrow(...args);
    },
  };
});

import { UnreadableFileError, type SlideMedia } from '@/lib/document/local-parser/run';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { importCourse } from '@/lib/server/course-import/import';
import { startCourseImportRunner } from '@/lib/server/course-import/runner';
import { configureGenerationRunHooks, type UploadContext } from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { MaterialExtractionError } from '@/lib/server/material-extraction/errors';
import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import type { RenderQueueConfig } from '@/lib/server/render-queue/config';
import { JobLeaseLostError } from '@/lib/server/render-queue/job-errors';
import { sweepRenderJobs } from '@/lib/server/render-queue/runner';
import { claimJob, resetRenderJobSchemaForTests } from '@/lib/server/render-queue/store';
import type { JobWorkerHandle } from '@/lib/server/render-queue/worker';
import { resolveStageAccess } from '@/lib/server/stage-access';
import { IMPORT_PACKAGE_MAX_BYTES, RENDER_PART_BYTES } from '@/runtime/contract';
import {
  RuntimeApiError,
  type NotificationFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

import { writeZip } from '../import/_package';
import { bootKernel, framesUntil, type Kernel } from '../kernel/server/_kernel';
import { FILES, IMAGE, manifest, packageOf, POSTER, slide, VIDEO, VOICE } from './_course-package';

const OWNER = 'anon:1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d';
const OTHER = 'anon:2c3d4e5f-6071-4b8c-9dae-1f2a3b4c5d6e';
const UNTIL = { timeout: 15_000, interval: 20 };
const FAST = { scanIntervalMs: 30, heartbeatIntervalMs: 30, leaseTtlMs: 500 };
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };

let serial = 0;
const newKey = () => `import-key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('course imports on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;
  let client: RuntimeClient;
  let runner: JobWorkerHandle | undefined;

  const start = (config = {}) => {
    runner = startCourseImportRunner({ config: { ...FAST, ...config } });
  };
  const register = async (
    bytes: number,
    as = client,
    folderId?: string,
    name = 'Tides.maic.zip',
  ) => {
    const body = { name, bytes, ...(folderId ? { folderId } : {}) };
    return (await as.registerImport({ idempotencyKey: newKey(), body })).resource.id;
  };
  const send = async (id: string, bytes: Buffer<ArrayBuffer>, as = client) => {
    for (let at = 0, number = 1; at < bytes.byteLength; at += RENDER_PART_BYTES, number += 1) {
      const body = bytes.subarray(at, at + RENDER_PART_BYTES);
      await as.putImportPart({ id, number: String(number), body });
    }
  };
  /** A package registered, sent and queued. */
  const submit = async (
    bytes: Buffer<ArrayBuffer>,
    as = client,
    folderId?: string,
    name?: string,
  ) => {
    const id = await register(bytes.byteLength, as, folderId, name);
    await send(id, bytes, as);
    await as.completeImport({ id, idempotencyKey: newKey() });
    return id;
  };
  const cancel = (id: string, as = client) => as.cancelImport({ id, idempotencyKey: newKey() });
  const poll = (id: string, as = client) => as.getImportSnapshot({ id });
  const ended = (id: string, status: string, as = client) =>
    vi.waitFor(async () => {
      const job = await poll(id, as);
      expect(job.status).toBe(status);
      return job;
    }, UNTIL);
  const count = async (sql: string, params: unknown[] = []) =>
    Number(
      (await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]!.n,
    );
  const assets = () => count('asset_entries');
  const courses = async (as = client) => (await as.listCourses()).courses;

  beforeAll(async () => {
    resetRenderJobSchemaForTests();
    // Read once, when the storage opens. Room for three of the test's videos.
    vi.stubEnv('ASSET_QUOTA_BYTES', String(3.5 * VIDEO.byteLength));
    kernel = await bootKernel('openmaic_course_import_test');
    pool = kernel.pool;
    client = kernel.as(OWNER);
    await client.listImports();
  });

  beforeEach(async () => {
    // Each test starts with an owner who has nothing.
    await pool.query('DELETE FROM render_jobs');
    await pool.query('DELETE FROM document_asset_refs');
    await pool.query('DELETE FROM document_stages');
    await pool.query('DELETE FROM pbl_project_installations');
    await pool.query('DELETE FROM asset_entries');
  });

  afterEach(async () => {
    mocks.beforeStore = null;
    await runner?.stop({ timeoutMs: 5000 });
    runner = undefined;
    resetGenerationRunHooksForTests();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await kernel?.close();
    resetRenderJobSchemaForTests();
  });

  it('turns a package into a course, with its media, narration and poster', async () => {
    const bytes = await packageOf();
    expect(bytes.byteLength).toBeGreaterThan(RENDER_PART_BYTES);
    const id = await register(bytes.byteLength);
    expect(await poll(id)).toMatchObject({
      status: 'uploading',
      name: 'Tides.maic.zip',
      upload: { partBytes: RENDER_PART_BYTES, receivedParts: 0 },
    });
    await send(id, bytes);
    await client.completeImport({ id, idempotencyKey: newKey() });
    expect(await poll(id)).toMatchObject({ status: 'queued', progress: 0 });

    start();
    const { courseId } = await ended(id, 'succeeded');
    expect(await courses()).toMatchObject([{ id: courseId, name: 'Tides', sceneCount: 2 }]);
    const { scenes, generationComplete } = await client.getCourseSnapshot({ id: courseId! });
    expect(scenes.map(({ title, order }) => [title, order])).toEqual([
      ['Moon', 1],
      ['Sea', 2],
    ]);
    expect(generationComplete).toBe(true);
    // What a copy by someone else is decided by (`COURSE_GENERATING`).
    expect(await resolveStageAccess(courseId!, undefined)).toMatchObject({
      generationComplete: true,
    });
    const { rows } = await pool.query<{ data: Record<string, never> }>(
      'SELECT data FROM document_scenes WHERE stage_id = $1 ORDER BY scene_order',
      [courseId],
    );
    const [moon, sea] = rows.map((row) => row.data) as unknown as Array<{
      content: { canvas: { elements: Array<{ src: string; poster: string }> } };
      actions: Array<{ audioId: string }>;
    }>;
    const image = moon.content.canvas.elements[0].src;
    const video = sea.content.canvas.elements[0];
    const voice = moon.actions[0].audioId;
    for (const [assetId, mime, content] of [
      [image, 'image/png', IMAGE],
      [video.src, 'video/mp4', VIDEO],
      [video.poster, 'image/jpeg', POSTER],
      [voice, 'audio/mp3', VOICE],
    ] as const) {
      const stored = await pool.query(
        `SELECT mime, committed_at, bytes FROM asset_entries e
           JOIN asset_blobs b ON b.content_hash = e.content_hash WHERE id = $1`,
        [assetId],
      );
      expect(stored.rows[0], mime).toMatchObject({ mime, committed_at: expect.any(Date) });
      expect(Buffer.from(stored.rows[0].bytes).equals(content)).toBe(true);
    }
    expect(await assets()).toBe(4);
  });

  it('imports a project, and files the course in its folder', async () => {
    const bundle = packageBuiltin(installedProject({ id: 'greeting-python', version: '1.0.0' }));
    const { id: projectId, version, checksum } = bundle.entry;
    const files = Object.fromEntries(
      Object.entries(bundle.files).map(([path, text]) => [`${bundle.entry.root}/${path}`, text]),
    );
    const bytes = await packageOf(
      manifest({
        formatVersion: 2,
        requiredCapabilities: ['pbl-v3-projects@1'],
        pblProjects: [bundle.entry],
        mediaIndex: {},
        scenes: [
          {
            type: 'pbl',
            title: 'Project',
            order: 0,
            content: {
              type: 'pbl',
              projectV3: { id: projectId, version, packageId: checksum },
            },
          },
        ] as never,
      }),
      files,
    );
    const { resource: folder } = await client.createFolder({
      idempotencyKey: newKey(),
      body: { name: 'Physics' },
    });
    const id = await submit(bytes, client, folder.id);
    start();
    const { courseId } = await ended(id, 'succeeded');
    expect(await courses()).toMatchObject([{ id: courseId, folderId: folder.id }]);
    const { rows } = await pool.query<{ ref: PBLV3Reference }>(
      "SELECT data->'content'->'projectV3' AS ref FROM document_scenes WHERE stage_id = $1",
      [courseId],
    );
    expect(rows[0]!.ref).toEqual({ id: projectId, version, assetId: expect.any(String), checksum });
  });

  it('refuses a folder of someone else, and files in none once the folder is gone', async () => {
    const { resource: foreign } = await kernel
      .as(OTHER)
      .createFolder({ idempotencyKey: newKey(), body: { name: 'Theirs' } });
    expect(await refusal(register(10, client, foreign.id))).toEqual({
      status: 404,
      code: 'FOLDER_NOT_FOUND',
    });
    const { resource: folder } = await client.createFolder({
      idempotencyKey: newKey(),
      body: { name: 'Soon gone' },
    });
    const id = await submit(await packageOf(), client, folder.id);
    await client.deleteFolder({ id: folder.id, idempotencyKey: newKey() });
    start();
    await ended(id, 'succeeded');
    expect((await courses())[0]).not.toHaveProperty('folderId');
  });

  it.each([
    ['no ZIP', async () => Buffer.from('nothing of the kind'), 'IMPORT_INVALID_PACKAGE'],
    [
      'a path out of the package',
      async () => writeZip([{ name: 'manifest.json', data: '{}' }, { name: '../../a.sh' }]),
      'IMPORT_INVALID_PACKAGE',
    ],
    ['no manifest', async () => writeZip([{ name: 'a.txt' }]), 'IMPORT_INVALID_PACKAGE'],
    ['no JSON in it', () => packageOf('{"stage":'), 'IMPORT_INVALID_COURSE'],
    ['no course in it', () => packageOf('{"formatVersion":1}'), 'IMPORT_INVALID_COURSE'],
    [
      'a page that is none',
      () => packageOf(manifest({ scenes: [{ type: 'slide', title: 'x', order: 0 }] as never })),
      'IMPORT_INVALID_COURSE',
    ],
    [
      'a later format',
      () => packageOf(manifest({ formatVersion: 3 })),
      'IMPORT_UNSUPPORTED_VERSION',
    ],
    [
      'a file that says it has 300 MB',
      async () =>
        writeZip([
          { name: 'manifest.json', data: '{}' },
          { name: 'media/a.mp4', data: 'x', method: 8, size: 300 * 1024 * 1024 },
        ]),
      'IMPORT_TOO_LARGE',
    ],
  ])('fails for good, and stores nothing, for %s', async (_what, bytes, errorCode) => {
    const id = await submit(Buffer.from(await bytes()));
    start();
    expect(await ended(id, 'failed')).toMatchObject({ errorCode });
    expect(await courses()).toEqual([]);
    expect(await assets()).toBe(0);
    const { rows } = await pool.query('SELECT attempt FROM render_jobs WHERE id = $1', [id]);
    expect(rows[0].attempt).toBe(1);
  });

  it('makes no course of a package with a damaged file', async () => {
    const damaged = writeZip([
      { name: 'manifest.json', data: JSON.stringify(manifest()) },
      ...Object.entries(FILES).map(([name, data]) => ({
        name,
        data,
        ...(name === 'media/gen_vid.mp4' ? { crc: 1 } : {}),
      })),
    ]);
    const id = await submit(Buffer.from(damaged));
    start();
    expect(await ended(id, 'failed')).toMatchObject({ errorCode: 'IMPORT_INVALID_PACKAGE' });
    expect(await courses()).toEqual([]);
    // What it had stored is used by nothing, and expires.
    expect(await count('asset_entries WHERE committed_at IS NOT NULL OR expires_at IS NULL')).toBe(
      0,
    );
  });

  it('budgets every saved copy of an SVG and resumes with the same assets', async () => {
    const page = manifest().scenes[0]!;
    if (page.content.type !== 'slide') throw new Error('Expected a slide');
    const { canvas } = page.content;
    const files = {
      'media/moon.svg': '<svg/>',
      'media/sea.svg': '<svg />  ',
      'media/sun.svg': '<svg /> ',
      'media/star.svg': '<svg/>',
    };
    // Two moons use 12 of 20 bytes. The sea is too big, the sun fits exactly.
    const course = manifest({
      scenes: ['moon', 'moon', 'sea', 'sun', 'star'].map((src, order) => ({
        ...page,
        order,
        actions: [],
        content: {
          type: 'slide',
          canvas: { ...canvas, elements: [{ ...canvas.elements[0]!, src }] },
        },
      })),
      mediaIndex: Object.fromEntries(
        Object.keys(files).map((path) => [path, { type: 'image', mimeType: 'image/svg+xml' }]),
      ),
    });
    const id = await submit(await packageOf(course, files));
    const dead = (await claimJob('course-import', 'dead', FAST.leaseTtlMs))!;
    mocks.beforeStore = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('interrupted'));
    await expect(importCourse(dead, new AbortController().signal)).rejects.toThrow('interrupted');
    expect(await assets()).toBe(1);

    mocks.beforeStore = null;
    start();
    const { courseId } = await ended(id, 'succeeded');
    const { rows } = await pool.query(
      `SELECT coalesce(convert_from(b.bytes, 'UTF8'), s.data #>> '{content,canvas,elements,0,src}') AS image
         FROM document_scenes s
         LEFT JOIN asset_entries e ON e.id = s.data #>> '{content,canvas,elements,0,src}'
         LEFT JOIN asset_blobs b ON b.content_hash = e.content_hash
        WHERE s.stage_id = $1 ORDER BY s.scene_order`,
      [courseId],
    );
    const inline = (svg: string) =>
      `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    const moon = inline(files['media/moon.svg']);
    expect(rows.map(({ image }) => image)).toEqual([
      moon,
      moon,
      files['media/sea.svg'],
      inline(files['media/sun.svg']),
      files['media/star.svg'],
    ]);
    expect(await assets()).toBe(2);
  });

  it('goes on where a process died, with one course and each file once', async () => {
    const id = await submit(await packageOf());
    const dead = (await claimJob('course-import', 'dead', FAST.leaseTtlMs))!;
    let stored = 0;
    mocks.beforeStore = async () => {
      if ((stored += 1) > 2) throw new Error('the process is gone');
    };
    await expect(importCourse(dead, new AbortController().signal)).rejects.toThrow('gone');
    expect(await assets()).toBe(2);
    expect(await courses()).toEqual([]);
    expect(await poll(id)).toMatchObject({ status: 'importing' });

    const more = vi.fn(async () => {});
    mocks.beforeStore = more;
    start();
    await ended(id, 'succeeded');
    expect(more).toHaveBeenCalledTimes(2);
    expect(await assets()).toBe(4);
    expect(await courses()).toHaveLength(1);
  });

  it('lets a worker that was taken over write nothing any more', async () => {
    const id = await submit(await packageOf());
    const slow = (await claimJob('course-import', 'slow', FAST.leaseTtlMs))!;
    let goOn = () => {};
    const held = new Promise<void>((resolve) => (goOn = resolve));
    let storing = () => {};
    const reached = new Promise<void>((resolve) => (storing = resolve));
    mocks.beforeStore = () => {
      storing();
      return held;
    };
    const old = importCourse(slow, new AbortController().signal);
    const outcome = expect(old).rejects.toBeInstanceOf(JobLeaseLostError);
    await reached;
    mocks.beforeStore = null;
    start();
    await ended(id, 'succeeded');
    goOn();
    await outcome;
    expect(await courses()).toHaveLength(1);
    expect(await assets()).toBe(4);
  });

  it('gives an import up when the process stops, without counting the attempt', async () => {
    const id = await submit(await packageOf());
    let storing = () => {};
    const reached = new Promise<void>((resolve) => (storing = resolve));
    let goOn = () => {};
    mocks.beforeStore = () => {
      storing();
      return new Promise((resolve) => (goOn = resolve));
    };
    start({ leaseTtlMs: 60_000 });
    await reached;
    mocks.beforeStore = null;
    const stopped = runner!.stop();
    goOn();
    await stopped;
    const { rows } = await pool.query('SELECT attempt, lease_worker_id FROM render_jobs');
    expect(rows).toEqual([{ attempt: 0, lease_worker_id: null }]);
    // The next process does not wait for the lease.
    start({ leaseTtlMs: 60_000 });
    await ended(id, 'succeeded');
    expect(await courses()).toHaveLength(1);
    expect(await assets()).toBe(4);
  });

  it('fails an import that keeps breaking off', async () => {
    const id = await submit(await packageOf());
    const failing = vi.fn(async () => {
      throw new Error('the bucket is away');
    });
    mocks.beforeStore = failing;
    start({ leaseTtlMs: 100 });
    expect(await ended(id, 'failed')).toMatchObject({ errorCode: 'IMPORT_FAILED' });
    expect(failing).toHaveBeenCalledTimes(3);
    expect(await courses()).toEqual([]);
  });

  it('stops at a cancel, and makes no course', async () => {
    const id = await submit(await packageOf());
    let goOn = () => {};
    let storing = () => {};
    const reached = new Promise<void>((resolve) => (storing = resolve));
    mocks.beforeStore = () => {
      storing();
      return new Promise((resolve) => (goOn = resolve));
    };
    start();
    await reached;
    mocks.beforeStore = null;
    await cancel(id);
    goOn();
    expect(await poll(id)).toMatchObject({ status: 'cancelled' });
    await runner!.stop();
    expect(await courses()).toEqual([]);
    expect(await count("render_jobs WHERE status = 'cancelled'")).toBe(1);
    // Cancelling what has ended changes nothing, and it does not start again.
    await cancel(id);
    expect(await refusal(client.completeImport({ id, idempotencyKey: newKey() }))).toEqual(
      NOT_FOUND,
    );
  });

  it('makes one course however often its commands are repeated', async () => {
    const bytes = await packageOf();
    const key = newKey();
    const body = { name: 'Tides.maic.zip', bytes: bytes.byteLength };
    const [first, again] = [
      await client.registerImport({ idempotencyKey: key, body }),
      await client.registerImport({ idempotencyKey: key, body }),
    ];
    const { id } = first.resource;
    expect(again.resource.id).toBe(id);
    await send(id, bytes);
    await send(id, bytes);
    const complete = newKey();
    await Promise.all([
      client.completeImport({ id, idempotencyKey: complete }),
      client.completeImport({ id, idempotencyKey: complete }),
      client.completeImport({ id, idempotencyKey: newKey() }),
    ]);
    start();
    await ended(id, 'succeeded');
    await client.completeImport({ id, idempotencyKey: complete });
    await client.completeImport({ id, idempotencyKey: newKey() });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await courses()).toHaveLength(1);
    // The same package imported again on purpose is another course.
    await ended(await submit(bytes), 'succeeded');
    expect(await courses()).toHaveLength(2);
  });

  it('keeps importing for someone who signs in meanwhile', async () => {
    const visitor = `anon:${randomUUID()}`;
    const account = `account-${randomUUID().slice(0, 8)}`;
    const id = await submit(await packageOf(), kernel.as(visitor));
    let goOn = () => {};
    let storing = () => {};
    const reached = new Promise<void>((resolve) => (storing = resolve));
    mocks.beforeStore = () => {
      storing();
      return new Promise((resolve) => (goOn = resolve));
    };
    start();
    await reached;
    mocks.beforeStore = null;
    await claimOwner(visitor, account, { toKind: 'user' });
    goOn();
    const { courseId } = await ended(id, 'succeeded', kernel.as(account));
    expect(await courses(kernel.as(account))).toMatchObject([{ id: courseId, owned: true }]);
    expect(await courses(kernel.as(visitor))).toEqual([]);
  });

  it('fails when the storage of the owner is full', async () => {
    const videos = [1, 2, 3, 4].map((n) => `media/${n}.mp4`);
    const mediaIndex = Object.fromEntries(
      videos.map((path) => [path, { type: 'generated', mimeType: 'video/mp4' }]),
    ) as ClassroomManifest['mediaIndex'];
    const files = Object.fromEntries(videos.map((path) => [path, randomBytes(VIDEO.byteLength)]));
    const id = await submit(await packageOf(manifest({ mediaIndex }), files));
    start();
    expect(await ended(id, 'failed')).toMatchObject({ errorCode: 'ASSET_QUOTA_EXCEEDED' });
    expect(await courses()).toEqual([]);
  });

  it('asks the host about the package, once', async () => {
    const asked: UploadContext[] = [];
    let allow = false;
    configureGenerationRunHooks({
      name: 'host',
      authorizeUpload: async (context) => {
        asked.push(context);
        return allow
          ? { allow: true }
          : { allow: false, status: 403, code: 'HOST_NO_IMPORTS', message: 'Not in your plan' };
      },
    });
    const body = { name: 'Tides.maic.zip', bytes: 10 };
    const key = newKey();
    expect(await refusal(client.registerImport({ idempotencyKey: key, body }))).toMatchObject({
      status: 403,
    });
    expect(await count('render_jobs')).toBe(0);
    allow = true;
    await client.registerImport({ idempotencyKey: key, body });
    allow = false;
    await client.registerImport({ idempotencyKey: key, body });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ ownerId: OWNER, mimeType: 'application/zip', ...body });
  });

  it('limits the size of a package and the imports of one owner', async () => {
    expect(await refusal(register(IMPORT_PACKAGE_MAX_BYTES + 1))).toEqual({
      status: 413,
      code: 'INVALID_SIZE',
    });
    const bytes = await packageOf(manifest({ scenes: [], mediaIndex: {} }), {});
    for (let n = 0; n < 3; n += 1) await submit(bytes);
    expect(await refusal(register(10))).toEqual({ status: 429, code: 'ACTIVE_IMPORT_LIMIT' });
    await register(10, kernel.as(OTHER));
  });

  it('takes no import where the file storage cannot hold its package', async () => {
    mocks.hostBytes = true;
    try {
      expect(await refusal(register(10))).toEqual({ status: 501, code: 'STORAGE_UNSUPPORTED' });
      expect(await count('render_jobs')).toBe(0);
    } finally {
      mocks.hostBytes = false;
    }
  });

  describe('of a PowerPoint file', () => {
    // Two parts, so that they are put together again.
    const FILE = randomBytes(RENDER_PART_BYTES + 100);
    const send = (as = client) => submit(FILE, as, undefined, 'The tides.pptx');
    type Reads = { storeMedia: (media: SlideMedia) => Promise<string>; signal: AbortSignal };
    const image = (src: string) => ({ id: src, type: 'image', fixedRatio: true, src, ...BOX });
    const BOX = { left: 0, top: 0, width: 100, height: 100, rotate: 0 };
    const PNG = { kind: 'image', mimeType: 'image/png', bytes: IMAGE } as const;

    it('makes a page of each slide, with its media and its notes as narration', async () => {
      mocks.presentation.mockImplementation(async (file: Buffer, { storeMedia }: Reads) => {
        expect(file.equals(FILE)).toBe(true);
        const first = { ...slide([image(await storeMedia(PNG))]), script: ' Look  up. ' };
        return { pageCount: 2, slides: [first, slide([])] };
      });
      start();
      const { courseId } = await ended(await send(), 'succeeded');
      const { rows } = await pool.query(
        'SELECT data FROM document_scenes WHERE stage_id = $1 ORDER BY scene_order',
        [courseId],
      );
      expect(rows.map(({ data }) => data.title)).toEqual(['Look up.', 'Slide 2']);
      expect(rows[0].data.actions).toMatchObject([{ type: 'speech', text: 'Look up.' }]);
      const { src } = rows[0].data.content.canvas.elements[0];
      expect(await count('document_asset_refs WHERE asset_id = $1', [src])).toBe(1);
      expect(await courses()).toMatchObject([{ id: courseId, name: 'The tides' }]);
      const { generationComplete } = await client.getCourseSnapshot({ id: courseId! });
      expect(generationComplete).toBe(true);
    });

    it.each([
      [new UnreadableFileError('No ZIP'), 'IMPORT_INVALID_PPTX'],
      [
        new MaterialExtractionError('Too much', false, { reasonCode: 'too_complex' }),
        'IMPORT_PPTX_TOO_LARGE',
      ],
      [{ pageCount: 0, slides: [] }, 'IMPORT_INVALID_PPTX'],
    ])('makes no course of what cannot be one: %s', async (answer, errorCode) => {
      mocks.presentation.mockReset();
      if (answer instanceof Error) mocks.presentation.mockRejectedValue(answer);
      else mocks.presentation.mockResolvedValue(answer);
      start();
      expect(await ended(await send(), 'failed')).toMatchObject({ errorCode });
      expect(mocks.presentation).toHaveBeenCalledOnce();
      expect(mocks.presentation.mock.calls[0]![1]).toMatchObject({
        maxSlides: 300,
        refuseMore: true,
      });
      expect(await courses()).toEqual([]);
    });

    it('reads it again where the parser broke down, and stores its media once', async () => {
      mocks.presentation
        .mockReset()
        .mockImplementationOnce(async (_, { storeMedia }: Reads) => {
          await storeMedia(PNG);
          throw new MaterialExtractionError('Killed', true);
        })
        .mockImplementation(async (_, { storeMedia }: Reads) => ({
          pageCount: 1,
          slides: [slide([image(await storeMedia(PNG))])],
        }));
      start();
      await ended(await send(), 'succeeded');
      expect(await courses()).toHaveLength(1);
      expect(await assets()).toBe(1);
    });

    it.each([false, true])(
      'replays an accepted upload after the limit falls (host: %s)',
      async (host) => {
        if (host)
          configureGenerationRunHooks({
            name: 'host',
            authorizeUpload: async () => ({ allow: true }),
          });
        const body = { name: 'Tides.pptx', bytes: 10 };
        const request = { idempotencyKey: newKey(), body };
        const first = await client.registerImport(request);
        mocks.documentLimit = 9;
        try {
          expect((await client.registerImport(request)).resource).toEqual(first.resource);
          expect(await refusal(client.registerImport({ idempotencyKey: newKey(), body }))).toEqual({
            status: 413,
            code: 'INVALID_SIZE',
          });
        } finally {
          mocks.documentLimit = undefined;
        }
      },
    );

    it('may be as large as a material', async () => {
      const tooLarge = register(MATERIAL_DOCUMENT_UPLOAD_LIMIT + 1, client, undefined, 'a.PPTX');
      expect(await refusal(tooLarge)).toEqual({ status: 413, code: 'INVALID_SIZE' });
    });
  });

  it('shows an import to nobody else', async () => {
    const other = kernel.as(OTHER);
    const id = await register(10);
    expect((await other.listImports()).imports).toEqual([]);
    expect(await refusal(poll(id, other))).toEqual(NOT_FOUND);
    expect(await refusal(cancel(id, other))).toEqual(NOT_FOUND);
    expect(await refusal(send(id, Buffer.from('0123456789'), other))).toEqual(NOT_FOUND);
    expect((await client.listImports()).imports.map((job) => job.id)).toEqual([id]);
  });

  it('notifies about imports, and forgets the package and later the import', async () => {
    const notified = async (query: { tail: true } | { afterSeq: number }) =>
      framesUntil<NotificationFrame>(
        await client.streamNotifications(query),
        (frame) => frame.type === 'caught_up',
      );
    const caughtUp = (await notified({ tail: true })).at(-1)!;
    if (caughtUp.type !== 'caught_up') throw new Error(`Not caught up: ${caughtUp.type}`);
    const id = await submit(await packageOf());
    start();
    const { seq, courseId } = await ended(id, 'succeeded');
    expect(await notified({ afterSeq: caughtUp.seq })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resource: { type: 'import', id }, resourceSeq: seq }),
        expect.objectContaining({ resource: { type: 'course', id: courseId } }),
      ]),
    );
    const config = { ...FAST, staleUploadMs: 3_600_000 } as unknown as RenderQueueConfig;
    await sweepRenderJobs({ ...config, retentionMs: 3_600_000 });
    expect(await count('asset_prefixed_bytes WHERE prefix LIKE $1', [`render-jobs/${id}/%`])).toBe(
      0,
    );
    expect((await poll(id)).status).toBe('succeeded');
    await sweepRenderJobs({ ...config, retentionMs: 0 });
    expect(await refusal(poll(id))).toEqual(NOT_FOUND);
    // The course stays.
    expect(await courses()).toHaveLength(1);
  });
});
