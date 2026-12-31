/**
 * Course exports on PostgreSQL: the `exports` resource over the Runtime's HTTP
 * entry, and the runner that makes the file. The course comes from the import,
 * and its package goes through the import again: what one writes the other reads.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Runs before a media file is read. */
  beforeRead: null as null | (() => Promise<void>),
}));
vi.mock('@/lib/server/course-export/assets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/course-export/assets')>();
  return {
    ...actual,
    courseAssets: async (ownerId: string) => {
      const assets = await actual.courseAssets(ownerId);
      return {
        ...assets,
        identify: async (ref: string) => {
          const file = await assets.identify(ref);
          const stream = file?.stream;
          if (!stream) return file;
          return {
            ...file,
            async *stream(signal: AbortSignal) {
              await mocks.beforeRead?.();
              yield* stream(signal);
            },
          };
        },
        read: async (ref: string) => {
          await mocks.beforeRead?.();
          return assets.read(ref);
        },
      };
    },
  };
});

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import * as proxy from '@/lib/server/proxy-fetch';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { CLASSROOMS_DIR } from '@/lib/server/classroom-storage';
import { exportCourse, startCourseExportRunner } from '@/lib/server/course-export/runner';
import { startCourseImportRunner } from '@/lib/server/course-import/runner';
import {
  configureGenerationRunHooks,
  type ExportContext,
  type ExportDecision,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import { JobLeaseLostError } from '@/lib/server/render-queue/job-errors';
import { readRenderParts, renderJobBytes } from '@/lib/server/render-queue/bytes';
import { prepareRenderInput } from '@/lib/server/render-queue/source';
import {
  claimRenderJob,
  releaseRenderJob,
  claimJob,
  resetRenderJobSchemaForTests,
} from '@/lib/server/render-queue/store';
import type { JobWorkerHandle } from '@/lib/server/render-queue/worker';
import { RENDER_PART_BYTES } from '@/runtime/contract';
import { RuntimeApiError, type RuntimeClient } from '@/runtime/contract/generated/sdk';

import { openBytes } from '../import/_package';
import { bootKernel, type Kernel } from '../kernel/server/_kernel';
import { FILES, IMAGE, manifest, packageOf, POSTER, VIDEO, VOICE } from './_course-package';

const OWNER = 'anon:3d4e5f60-7182-4c9d-8eaf-2a3b4c5d6e7f';
const OTHER = 'anon:4e5f6071-8293-4dae-9fb0-3b4c5d6e7f80';
const UNTIL = { timeout: 15_000, interval: 20 };
const CLIP = randomBytes(700);
const FAST = { scanIntervalMs: 30, heartbeatIntervalMs: 30, leaseTtlMs: 500 };
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };

let serial = 0;
const newKey = () => `export-key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

/** What a package holds: its manifest, and each other file by its path. */
async function unpacked(bytes: Uint8Array) {
  const archive = await openBytes(bytes);
  const files = new Map<string, Buffer>();
  for (const path of archive.files.keys()) files.set(path, Buffer.from(await archive.read(path)));
  const text = files.get('manifest.json')!.toString();
  files.delete('manifest.json');
  return { manifest: JSON.parse(text) as ClassroomManifest, files };
}

const page = (html: string) =>
  ({
    type: 'interactive',
    title: 'Play',
    order: 0,
    content: { type: 'interactive', html },
  }) as never;

/** A project page, with what its package declares and holds for it. */
function projectOf() {
  const { entry, files } = packageBuiltin(
    installedProject({ id: 'greeting-python', version: '1.0.0' }),
  );
  const projectV3 = { id: entry.id, version: entry.version, packageId: entry.checksum };
  return {
    course: {
      formatVersion: 2,
      requiredCapabilities: ['pbl-v3-projects@1'],
      pblProjects: [entry],
    } satisfies Partial<ClassroomManifest>,
    page: {
      type: 'pbl',
      title: 'Project',
      order: 0,
      content: { type: 'pbl', projectV3 },
    } as ClassroomManifest['scenes'][number],
    files: Object.fromEntries(
      Object.entries(files).map(([path, text]) => [`${entry.root}/${path}`, text]),
    ),
  };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('course exports on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;
  let client: RuntimeClient;
  let importer: JobWorkerHandle;
  let runner: JobWorkerHandle | undefined;

  const start = (config = {}) => {
    runner = startCourseExportRunner({ config: { ...FAST, ...config } });
  };
  const ended = <Job extends { status: string }>(read: () => Promise<Job>, status = 'succeeded') =>
    vi.waitFor(async () => {
      const job = await read();
      expect(job.status).toBe(status);
      return job;
    }, UNTIL);
  /** A course of `owner`, imported from a package. */
  const courseOf = async (bytes: Buffer<ArrayBuffer>, as = client) => {
    const body = { name: 'Tides.maic.zip', bytes: bytes.byteLength };
    const { id } = (await as.registerImport({ idempotencyKey: newKey(), body })).resource;
    for (let at = 0, number = 1; at < bytes.byteLength; at += RENDER_PART_BYTES, number += 1) {
      const part = bytes.subarray(at, at + RENDER_PART_BYTES);
      await as.putImportPart({ id, number: String(number), body: part });
    }
    await as.completeImport({ id, idempotencyKey: newKey() });
    return (await ended(() => as.getImportSnapshot({ id }))).courseId!;
  };
  const ask = async (courseId: string, as = client, idempotencyKey = newKey()) => {
    const body = { format: 'course-package' } as const;
    return (await as.startExport({ id: courseId, idempotencyKey, body })).resource.id;
  };
  const poll = (id: string, as = client) => as.getExportSnapshot({ id });
  const contentOf = async (id: string, as = client) =>
    new Uint8Array(await (await as.getExportContent({ id })).arrayBuffer());
  const exported = async (courseId: string, as = client) => {
    const id = await ask(courseId, as);
    const job = await ended(() => poll(id, as));
    return { job, ...(await unpacked(await contentOf(id, as))) };
  };
  /** Hold the next export at the moment it reads a media file. */
  const holdRead = () => {
    let goOn = () => {};
    let reading = () => {};
    const reached = new Promise<void>((resolve) => (reading = resolve));
    mocks.beforeRead = () => {
      reading();
      return new Promise((resolve) => (goOn = resolve));
    };
    return { reached, goOn: () => goOn() };
  };

  beforeAll(async () => {
    resetRenderJobSchemaForTests();
    kernel = await bootKernel('openmaic_course_export_test');
    pool = kernel.pool;
    client = kernel.as(OWNER);
    await client.listExports();
    importer = startCourseImportRunner({ config: FAST });
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM render_jobs');
    await pool.query('DELETE FROM document_asset_refs');
    await pool.query('DELETE FROM document_stages');
    await pool.query('DELETE FROM pbl_project_installations');
    await pool.query('DELETE FROM asset_entries');
    await pool.query('DELETE FROM asset_blobs');
  });

  afterEach(async () => {
    mocks.beforeRead = null;
    resetGenerationRunHooksForTests();
    await runner?.stop({ timeoutMs: 5000 });
    runner = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await importer?.stop({ timeoutMs: 5000 });
    await kernel?.close();
    resetRenderJobSchemaForTests();
  });

  it('refuses videos without a service and makes subtitles locally', async () => {
    vi.stubEnv('RENDER_SERVICE_URL', '');
    const courseId = await courseOf(await packageOf());
    expect((await client.listExports()).videoAvailable).toBe(false);
    for (const format of ['video', 'video-project'] as const) {
      expect(
        await refusal(
          client.startExport({ id: courseId, idempotencyKey: newKey(), body: { format } }),
        ),
      ).toEqual({ status: 501, code: 'RENDER_UNAVAILABLE' });
    }
    start();
    for (const format of ['subtitles-srt', 'subtitles-vtt'] as const) {
      const { id } = (
        await client.startExport({ id: courseId, idempotencyKey: newKey(), body: { format } })
      ).resource;
      expect(await ended(() => poll(id))).toMatchObject({ name: 'Tides.' + format.slice(-3) });
      expect(Buffer.from(await contentOf(id)).toString()).toContain('Hello');
    }
  });

  it('skips a missing video when estimating subtitle times', async () => {
    vi.stubEnv('RENDER_SERVICE_URL', '');
    const courseId = await courseOf(await packageOf());
    await pool.query(
      "UPDATE document_scenes SET data=jsonb_set(data,'{actions}',$2::jsonb) WHERE stage_id=$1 AND data->>'title'='Sea'",
      [courseId, JSON.stringify([{ id: 'play', type: 'play_video', elementId: 'v' }])],
    );
    await pool.query("DELETE FROM asset_entries WHERE mime='video/mp4'");
    start();
    const { id } = (
      await client.startExport({
        id: courseId,
        idempotencyKey: newKey(),
        body: { format: 'subtitles-srt' },
      })
    ).resource;
    expect(await ended(() => poll(id))).toMatchObject({
      notices: { missingMedia: 0, skippedVideos: 1 },
    });
  });

  it.each(['restart', 'cancel'])('%s during source packaging', async (mode) => {
    vi.stubEnv('RENDER_SERVICE_URL', 'http://localhost:9000');
    vi.spyOn(proxy, 'proxyFetch').mockResolvedValueOnce(
      Response.json({ sourceVersion: 1 }, { headers: { 'x-openmaic-render-owner-bound': '1' } }),
    );
    const courseId = await courseOf(await packageOf());
    const { id } = (
      await client.startExport({
        id: courseId,
        idempotencyKey: newKey(),
        body: { format: 'video-project' },
      })
    ).resource;
    expect(await poll(id)).toMatchObject({ queuePosition: 0, name: 'Tides-video.zip' });
    // Video and local exports have independent admission limits.
    expect(await poll(await ask(courseId))).toMatchObject({
      status: 'queued',
      format: 'course-package',
    });
    expect(await refusal(ask(courseId))).toEqual({ status: 429, code: 'ACTIVE_EXPORT_LIMIT' });
    const claim = async () =>
      (await claimRenderJob(newKey(), { dispatch: true, leaseTtlMs: 5000 }))!;
    const first = await claim();
    const held = holdRead();
    const signal = new AbortController().signal;
    const old = expect(prepareRenderInput(first, signal)).rejects.toBeInstanceOf(JobLeaseLostError);
    await held.reached;
    mocks.beforeRead = null;
    if (mode === 'cancel') await client.cancelExport({ id, idempotencyKey: newKey() });
    else await releaseRenderJob(first.lease);
    held.goOn();
    await old;
    if (mode === 'cancel') {
      expect(await poll(id)).toMatchObject({ status: 'cancelled' });
      return;
    }
    const next = await claim();
    await prepareRenderInput(next, signal);
    expect(next.job.inputParts.length).toBeGreaterThan(1);
    await releaseRenderJob(next.lease);
    const resumed = await claim();
    await prepareRenderInput(resumed, signal);
    expect(resumed.job.inputParts).toEqual(next.job.inputParts);
    const store = await renderJobBytes(pool, id, 'input');
    const chunks = [];
    for await (const chunk of readRenderParts(store, resumed.job.inputParts)) chunks.push(chunk);
    const zip = await openBytes(Buffer.concat(chunks));
    const manifest = JSON.parse(Buffer.from(await zip.read('source.json')).toString());
    expect(manifest).toMatchObject({
      version: 1,
      format: 'video-project',
      resolution: '1080p',
      fps: 30,
      quality: 'standard',
      burnInSubtitles: false,
      stage: { name: 'Tides' },
    });
    await client.cancelExport({ id, idempotencyKey: newKey() });
    expect(
      (
        await pool.query('SELECT 1 FROM asset_prefixed_bytes WHERE prefix=$1', [
          `render-jobs/${id}/input/`,
        ])
      ).rows,
    ).toEqual([]);
    for (const path of zip.files.keys()) expect(path).toMatch(/^(source\.json|media\/\d+)$/);
  });

  describe('authorizeExport of a host', () => {
    const jobs = async () =>
      (await pool.query("SELECT id FROM render_jobs WHERE kind = 'export'")).rows;
    const allow = { allow: true } as const;
    /** Again, after the import of the course has read them. */
    const configure = (hooks: Parameters<typeof configureGenerationRunHooks>[0]) => {
      resetGenerationRunHooksForTests();
      configureGenerationRunHooks(hooks);
    };

    it('is asked once per command about every format, after the limits', async () => {
      const courseId = await courseOf(await packageOf());
      const authorizeExport = vi.fn(async (_context: ExportContext) => allow);
      configure({ name: 'host', authorizeExport });
      const input = {
        id: courseId,
        idempotencyKey: newKey(),
        body: { format: 'pptx', placeholders: false } as const,
      };
      const first = await client.startExport(input);
      expect(authorizeExport).toHaveBeenCalledExactlyOnceWith({
        principal: expect.objectContaining({ ownerId: OWNER }),
        exportId: first.resource.id,
        courseId,
        options: input.body,
        headers: expect.any(Headers),
      });
      expect(await client.startExport(input)).toEqual({ ...first, duplicate: true });
      expect(await refusal(ask(courseId))).toEqual({ status: 429, code: 'ACTIVE_EXPORT_LIMIT' });
      expect(await refusal(ask('no-such-course'))).toEqual(NOT_FOUND);
      expect(authorizeExport).toHaveBeenCalledTimes(1);
    });

    it('refuses with its status, code and message, and the key can be used again', async () => {
      const courseId = await courseOf(await packageOf());
      const refused = { allow: false, status: 402, code: 'NO_CREDIT', message: 'Top up' } as const;
      const authorizeExport = vi
        .fn<() => Promise<ExportDecision>>()
        .mockResolvedValue(allow)
        .mockResolvedValueOnce(refused);
      configure({ name: 'host', authorizeExport });
      const key = newKey();
      await expect(ask(courseId, client, key)).rejects.toMatchObject({
        status: 402,
        code: 'NO_CREDIT',
        message: 'Top up',
      });
      expect(await jobs()).toEqual([]);
      const id = await ask(courseId, client, key);
      expect(await jobs()).toEqual([{ id }]);
    });

    it.each(['throws', 'answers with an invalid code', 'refuses with 401', 'refuses with 503'])(
      'exports nothing when the host %s',
      async (failure) => {
        const courseId = await courseOf(await packageOf());
        configure({
          name: 'host',
          async authorizeExport() {
            if (failure === 'throws') throw new Error('host failed');
            if (failure === 'refuses with 401') {
              return { allow: false, status: 401, code: 'SIGN_IN', message: 'Sign in' };
            }
            if (failure === 'refuses with 503') {
              return { allow: false, status: 503, code: 'BUSY', message: 'Busy' };
            }
            return { allow: false, status: 403, code: 'invalid', message: 'Refused' };
          },
        });
        expect(await refusal(ask(courseId))).toEqual({ status: 500, code: 'INTERNAL_ERROR' });
        expect(await jobs()).toEqual([]);
      },
    );
  });

  it.each(['<svg xmlns="http://www.w3.org/2000/svg"><text>Moon ☾</text></svg>', '<svg'])(
    'keeps an indexed SVG inline across a package round trip: %s',
    async (svg) => {
      const page = manifest().scenes[0]!;
      const course = manifest({
        scenes: [{ ...page, actions: [] }],
        mediaIndex: {
          'media/moon.svg': { type: 'image', sourceRef: 'gen_img', mimeType: 'image/svg+xml' },
        },
      });
      const courseId = await courseOf(await packageOf(course, { 'media/moon.svg': svg }));
      const id = await ask(courseId);
      start();
      await ended(() => poll(id));
      const bytes = await contentOf(id);
      const again = await exported(await courseOf(Buffer.from(bytes)));
      const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
      for (const result of [await unpacked(bytes), again]) {
        expect(result.manifest.scenes[0]!.content).toMatchObject({
          canvas: { elements: [{ src }] },
        });
        expect(result.files.size).toBe(0);
      }
    },
  );

  it('makes a package that holds the whole course and imports again', async () => {
    const courseId = await courseOf(await packageOf());
    const id = await ask(courseId);
    expect(await poll(id)).toMatchObject({ status: 'queued', courseId, name: 'Tides.maic.zip' });
    start();
    const job = await ended(() => poll(id));
    expect(job).toMatchObject({
      format: 'course-package',
      notices: { missingMedia: 0, unavailableHosts: [] },
      expiresAt: expect.any(Number),
    });
    const bytes = await contentOf(id);
    expect(bytes.byteLength).toBe(job.bytes);

    const { manifest: content, files } = await unpacked(bytes);
    expect([...files.keys()].sort()).toEqual(Object.keys(content.mediaIndex).sort());
    const byType = (type: string) =>
      Object.entries(content.mediaIndex)
        .filter(([, entry]) => (entry.mimeType ?? '').startsWith(type))
        .map(([path]) => files.get(path)!);
    // Compared as a whole: `toEqual` goes through a file byte by byte.
    const same = ([made, ...more]: Buffer[], bytes: Buffer) =>
      more.length === 0 && made!.equals(bytes);
    expect(same(byType('audio/'), VOICE)).toBe(true);
    expect(same(byType('video/'), VIDEO)).toBe(true);
    expect(
      byType('image/')
        .map(({ length }) => length)
        .sort(),
    ).toEqual([IMAGE.length, POSTER.length].sort());
    expect(content.scenes.map(({ title }) => title)).toEqual(['Moon', 'Sea']);
    expect(content.scenes[0]!.actions).toMatchObject([{ type: 'speech', text: 'Hello' }]);

    // Again through both ways: the second package says what the first one said.
    const again = await exported(await courseOf(Buffer.from(bytes)));
    expect(again.manifest.scenes.map(({ title }) => title)).toEqual(['Moon', 'Sea']);
    expect([...again.files.values()].map(({ length }) => length).sort()).toEqual(
      [...files.values()].map(({ length }) => length).sort(),
    );
  });

  it('exports the course as it was when it was asked for', async () => {
    const courseId = await courseOf(await packageOf());
    const id = await ask(courseId);
    await client.renameCourse({ id: courseId, idempotencyKey: newKey(), body: { name: 'Later' } });
    start();
    expect(await ended(() => poll(id))).toMatchObject({ name: 'Tides.maic.zip' });
    expect((await unpacked(await contentOf(id))).manifest.stage.name).toBe('Tides');
  });

  it.each([
    ['CON', '_CON.maic.zip'],
    ['com1.notes', '_com1.notes.maic.zip'],
    ['Console', 'Console.maic.zip'],
    ['Sun/Moon: a?', 'Sun_Moon_ a_.maic.zip'],
  ])('names the file of the course %j so that every system takes it', async (name, file) => {
    const { stage } = manifest();
    const courseId = await courseOf(await packageOf(manifest({ stage: { ...stage, name } })));
    expect(await poll(await ask(courseId))).toMatchObject({ name: file });
  });

  it('counts the media that is gone, and makes the package without it', async () => {
    const courseId = await courseOf(await packageOf());
    await pool.query("DELETE FROM asset_entries WHERE mime = 'video/mp4' OR mime LIKE 'audio/%'");
    start();
    const { job, manifest: content, files } = await exported(courseId);
    expect(job.notices).toEqual({ missingMedia: 2, unavailableHosts: [] });
    expect(files.size).toBe(2);
    expect(Object.values(content.mediaIndex)).toContainEqual(
      expect.objectContaining({ type: 'audio', missing: true }),
    );
  });

  it.each(['disk', 'relative', 'absolute'])('includes legacy narration from %s', async (source) => {
    const { configurePersistenceHooks, resetPersistenceHooksForTests } =
      await import('@/lib/server/persistence-hooks/registry');
    const origin = source === 'absolute' ? 'https://old.example' : '';
    const courseId = await courseOf(await packageOf());
    const address = `${origin}/api/classroom-media/${courseId}/media/clip.mp3`;
    const folder = join(CLASSROOMS_DIR, courseId);
    try {
      if (source === 'disk') {
        await mkdir(join(folder, 'media'), { recursive: true });
        await writeFile(join(folder, 'media', 'clip.mp3'), CLIP);
      } else {
        resetPersistenceHooksForTests();
        configurePersistenceHooks({
          name: 'host',
          courses: {
            async fetchMedia({ destination }) {
              await writeFile(destination, CLIP);
              return true;
            },
          },
        });
      }
      await pool.query(
        "UPDATE document_scenes SET data = jsonb_set(data, '{actions,0}', (data #> '{actions,0}') || $2::jsonb) WHERE stage_id = $1 AND data->>'title' = 'Moon'",
        [courseId, JSON.stringify({ audioId: address, audioUrl: address })],
      );
      start();
      const { job, manifest: content, files } = await exported(courseId);
      expect(job.notices!.missingMedia).toBe(0);
      const [action] = content.scenes[0]!.actions as { audioRef: string }[];
      expect(files.get(action!.audioRef)).toEqual(CLIP);
    } finally {
      resetPersistenceHooksForTests();
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('puts what an interactive page loads into it, and names what it could not get', async () => {
    const html =
      '<html><head><script src="/vendor/interactive/three@0.160.0/build/no-such-file.js"></script>' +
      '<link rel="stylesheet" href="http://127.0.0.1:9/theme.css"></head><body>Tides</body></html>';
    const courseId = await courseOf(
      await packageOf(manifest({ scenes: [page(html)], mediaIndex: {} }), {}),
    );
    start();
    const { job, manifest: content } = await exported(courseId);
    // Addresses inside the network of the server are never loaded.
    expect(job.notices!.unavailableHosts).toEqual(['127.0.0.1:9', 'cdn.jsdelivr.net']);
    const { html: made } = content.scenes[0]!.content as { html: string };
    // A hosted library that could not be put in is named where anyone can load it.
    expect(made).toContain('https://cdn.jsdelivr.net/npm/three@0.160.0/build/no-such-file.js');
    expect(made).not.toContain('openmaic-preview.invalid');
  });

  it('takes the projects of its owner along, and nobody else’s', async () => {
    const { course: declared, page: project, files } = projectOf();
    const course = manifest({ ...declared, mediaIndex: {}, scenes: [project] });
    const courseId = await courseOf(await packageOf(course, files));
    start();
    const made = await exported(courseId);
    expect(made.manifest).toMatchObject({
      formatVersion: 2,
      pblProjects: declared.pblProjects,
      scenes: [{ content: project.content }],
    });
    expect(made.files.size).toBe(Object.keys(files).length);
    await courseOf(Buffer.from(await contentOf(made.job.id)));
  });

  it('exports a course to whoever can open it, with its media', async () => {
    const courseId = await courseOf(await packageOf());
    start();
    const own = await exported(courseId);
    const viewed = await exported(courseId, kernel.as(OTHER));
    expect(own.job.notices).toMatchObject({ missingMedia: 0 });
    expect(viewed.job.notices).toEqual(own.job.notices);
    expect([...viewed.files.keys()]).toEqual([...own.files.keys()]);
  });

  it('refuses a course that is not there, and shows an export to nobody else', async () => {
    const other = kernel.as(OTHER);
    const courseId = await courseOf(await packageOf());
    expect(await refusal(ask('no-such-course'))).toMatchObject({ status: 404 });
    start();
    const id = await ask(courseId);
    await ended(() => poll(id));
    expect(await refusal(poll(id, other))).toEqual(NOT_FOUND);
    expect(await refusal(contentOf(id, other))).toEqual(NOT_FOUND);
    expect(await refusal(other.cancelExport({ id, idempotencyKey: newKey() }))).toEqual(NOT_FOUND);
    expect((await other.listExports()).exports).toEqual([]);
    expect((await client.listExports()).exports).toMatchObject([{ id, courseId }]);
  });

  it('starts one export however often its command is repeated, and one at a time', async () => {
    const courseId = await courseOf(await packageOf());
    const key = newKey();
    const id = await ask(courseId, client, key);
    expect(await ask(courseId, client, key)).toBe(id);
    expect(await refusal(ask(courseId))).toEqual({ status: 429, code: 'ACTIVE_EXPORT_LIMIT' });
    start();
    await ended(() => poll(id));
    await client.deleteCourse({ id: courseId, idempotencyKey: newKey() });
    // Its answer stays what it was, and so does the file.
    expect(await ask(courseId, client, key)).toBe(id);
    expect((await contentOf(id)).byteLength).toBeGreaterThan(VIDEO.byteLength);
  });

  it('fails without another attempt when the course is too large', async () => {
    const courseId = await courseOf(await packageOf());
    await pool.query(
      "UPDATE asset_blobs SET byte_size = 300 * 1024 * 1024 WHERE content_hash IN (SELECT content_hash FROM asset_entries WHERE mime = 'video/mp4')",
    );
    start();
    const id = await ask(courseId);
    expect(await ended(() => poll(id), 'failed')).toMatchObject({ errorCode: 'EXPORT_TOO_LARGE' });
    const { rows } = await pool.query('SELECT attempt FROM render_jobs WHERE id = $1', [id]);
    expect(rows).toEqual([{ attempt: 1 }]);
    expect(await refusal(contentOf(id))).toEqual(NOT_FOUND);
  });

  it('starts over where a process died, and lets that one write nothing any more', async () => {
    const courseId = await courseOf(await packageOf());
    const id = await ask(courseId);
    const slow = (await claimJob('export', 'slow', FAST.leaseTtlMs))!;
    const held = holdRead();
    const old = expect(exportCourse(slow, new AbortController().signal)).rejects.toBeInstanceOf(
      JobLeaseLostError,
    );
    await held.reached;
    mocks.beforeRead = null;
    start();
    const { bytes } = await ended(() => poll(id));
    held.goOn();
    await old;
    const content = await contentOf(id);
    expect(content.byteLength).toBe(bytes);
    expect((await unpacked(content)).files.size).toBe(4);
  });

  it('stops at a cancel', async () => {
    const courseId = await courseOf(await packageOf());
    const held = holdRead();
    start();
    const id = await ask(courseId);
    await held.reached;
    mocks.beforeRead = null;
    await client.cancelExport({ id, idempotencyKey: newKey() });
    held.goOn();
    await runner!.stop();
    expect(await poll(id)).toMatchObject({ status: 'cancelled' });
    expect(await refusal(contentOf(id))).toEqual(NOT_FOUND);
    // The next one does not wait for it.
    start();
    const next = await ask(courseId);
    await ended(() => poll(next));
  });

  it('goes on for someone who signs in meanwhile, with their media and projects', async () => {
    const visitor = `anon:${randomUUID()}`;
    const account = `account-${randomUUID().slice(0, 8)}`;
    const project = projectOf();
    const course = manifest({
      ...project.course,
      scenes: [...manifest().scenes, { ...project.page, order: 2 }],
    });
    const media = { ...FILES, ...project.files };
    const courseId = await courseOf(await packageOf(course, media), kernel.as(visitor));
    const held = holdRead();
    start();
    const id = await ask(courseId, kernel.as(visitor));
    await held.reached;
    mocks.beforeRead = null;
    await claimOwner(visitor, account, { toKind: 'user' });
    held.goOn();
    const job = await ended(() => poll(id, kernel.as(account)));
    expect(job.notices!.missingMedia).toBe(0);
    const made = await unpacked(await contentOf(id, kernel.as(account)));
    expect(made.files.size).toBe(Object.keys(media).length);
    expect(made.manifest.pblProjects).toEqual(project.course.pblProjects);
  });

  it('answers a part of the file, so that a broken download goes on', async () => {
    const courseId = await courseOf(await packageOf());
    start();
    const id = await ask(courseId);
    const { bytes } = await ended(() => poll(id));
    const whole = await contentOf(id);
    const get = (headers: Record<string, string>) =>
      kernel.fetch(OWNER, `/v1/exports/${id}/content`, { headers });
    const rest = await get({ range: `bytes=${bytes! - 100}-` });
    expect(rest.status).toBe(206);
    expect(rest.headers.get('content-range')).toBe(`bytes ${bytes! - 100}-${bytes! - 1}/${bytes}`);
    expect(rest.headers.get('content-disposition')).toContain('Tides.maic.zip');
    expect(Buffer.from(await rest.arrayBuffer()).equals(whole.subarray(-100))).toBe(true);
    // Across the border of two stored pieces.
    const middle = await get({ range: `bytes=${RENDER_PART_BYTES - 5}-${RENDER_PART_BYTES + 4}` });
    expect(
      Buffer.from(await middle.arrayBuffer()).equals(
        whole.subarray(RENDER_PART_BYTES - 5, RENDER_PART_BYTES + 5),
      ),
    ).toBe(true);
    expect((await get({ range: `bytes=${bytes}-` })).status).toBe(416);
  });

  it.each([
    ['pptx', 'Tides.pptx', 'presentationml.presentation', /^ppt\/slides\/slide\d+\.xml$/, 2],
    ['resource-pack', 'Tides.zip', 'application/zip', /\.pptx$/, 1],
    ['script-docx', 'Tides-script.docx', 'wordprocessingml.document', /^word\/document\.xml$/, 1],
  ] as const)('makes %s, with its name and type', async (format, name, type, path, count) => {
    const courseId = await courseOf(await packageOf());
    start();
    const body = { format, language: 'en-US' };
    const { id } = (await client.startExport({ id: courseId, idempotencyKey: newKey(), body }))
      .resource;
    const job = await ended(() => poll(id));
    expect(job).toMatchObject({ format, name, notices: { missingMedia: 0 } });
    const response = await client.getExportContent({ id });
    expect(response.headers.get('content-type')).toContain(type);
    const archive = await openBytes(new Uint8Array(await response.arrayBuffer()));
    expect([...archive.files.keys()].filter((file) => path.test(file))).toHaveLength(count);
    if (format !== 'script-docx') {
      const deck = format === 'pptx' ? archive : await openBytes(await archive.read('Tides.pptx'));
      const clip = [...deck.files.keys()].find((file) => file.endsWith('.mp4'));
      expect(Buffer.from(await deck.read(clip!)).equals(VIDEO)).toBe(true);
    }
  });

  it.each([
    ['script-md', 'Tides-script.md', 'text/markdown', '# Tides\n\n## Moon\n\nHello'],
    ['html', 'Tides.html', 'text/html', '<!DOCTYPE html>'],
  ] as const)('makes %s, with its name and type', async (format, name, type, begins) => {
    const courseId = await courseOf(await packageOf());
    start();
    const body = { format, language: 'en-US' };
    const { id } = (await client.startExport({ id: courseId, idempotencyKey: newKey(), body }))
      .resource;
    expect(await ended(() => poll(id))).toMatchObject({ format, name });
    const response = await client.getExportContent({ id });
    expect(response.headers.get('content-type')).toContain(type);
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect((await response.text()).slice(0, begins.length).toLowerCase()).toBe(
      begins.toLowerCase(),
    );
  });

  it('says that a course without pages has nothing for a file', async () => {
    const empty = await courseOf(await packageOf(manifest({ scenes: [], mediaIndex: {} }), {}));
    start();
    const body = { format: 'pptx', language: 'en-US' } as const;
    const { id } = (await client.startExport({ id: empty, idempotencyKey: newKey(), body }))
      .resource;
    expect(await ended(() => poll(id), 'failed')).toMatchObject({ errorCode: 'EXPORT_EMPTY' });
  });
});
