/**
 * Video exports on PostgreSQL: the `renders` resource over the Runtime's HTTP
 * entry, the runner that sends queued jobs to the render service and follows
 * them, and the sweep that deletes what they stored. The render service is a
 * fake behind `proxyFetch`; everything else is real, the byte store included
 * (no bucket, so parts land in `asset_prefixed_bytes`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  /** An object store to use instead of the PostgreSQL byte layer. */
  externalBytes: null as null | import('@openmaic/storage/asset/pg').AssetByteStore,
  /** Runs before each write to a namespace of the PostgreSQL byte layer. */
  beforePgWrite: null as null | ((prefix: string) => Promise<void>),
}));
vi.mock('@/lib/persistence/asset-byte-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/persistence/asset-byte-store')>();
  return {
    ...actual,
    resolveConfiguredAssetByteStore: async (
      queryable: Parameters<typeof actual.resolveConfiguredAssetByteStore>[0],
    ) => {
      if (mocks.externalBytes) return mocks.externalBytes;
      const base = await actual.resolveConfiguredAssetByteStore(queryable);
      if (!mocks.beforePgWrite) return base;
      return {
        ...base,
        read: (hash) => base.read(hash),
        write: (hash, bytes, options) => base.write(hash, bytes, options),
        delete: (hash) => base.delete(hash),
        withPrefix: (prefix: string) => {
          const store = base.withPrefix!(prefix);
          return {
            read: (hash) => store.read(hash),
            delete: (hash) => store.delete(hash),
            write: async (hash, bytes, options) => {
              await mocks.beforePgWrite?.(prefix);
              return store.write(hash, bytes, options);
            },
          };
        },
      } satisfies import('@openmaic/storage/asset/pg').AssetByteStore;
    },
  };
});
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch: mocks.proxyFetch }));

import { RENDER_ARCHIVE_MAX_BYTES, RENDER_PART_BYTES, RenderList } from '@/runtime/contract';
import {
  RuntimeApiError,
  type NotificationFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import {
  configureGenerationRunHooks,
  type ExportContext,
  type ExportDecision,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import * as exportHooks from '@/lib/server/generation-run-hooks/export';
import { claimOwner } from '@/lib/persistence/owner-claims';
import type { AssetByteStore } from '@openmaic/storage/asset/pg';
import type { RenderQueueConfig } from '@/lib/server/render-queue/config';
import {
  startRenderQueueRunner,
  sweepRenderJobs,
  type RenderQueueRunnerHandle,
} from '@/lib/server/render-queue/runner';
import {
  beginRenderJobDispatch,
  claimRenderJob,
  markRenderJobDispatched,
  resetRenderJobSchemaForTests,
} from '@/lib/server/render-queue/store';

import { bootKernel, framesUntil, type Kernel } from '../kernel/server/_kernel';

const OWNER = 'anon:4a1f2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const OTHER = 'anon:7b6a5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d';
const RENDER_URL = 'http://render-service:9000';
const UNTIL = { timeout: 15_000, interval: 20 };

/** Fast timings, so a test drives the runner through its states in seconds. */
const FAST: Partial<RenderQueueConfig> = {
  scanIntervalMs: 30,
  pollIntervalMs: 30,
  heartbeatIntervalMs: 30,
  // Well above the heartbeat: a slow database must not look like a dead worker.
  leaseTtlMs: 2000,
  lostAfterMs: 200,
  sweepIntervalMs: 60_000,
};

interface FakeJob {
  owner: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress: number;
}

/** The render service: owner-bound job routes and `/health`, in memory. */
const render = {
  accepting: true,
  down: false,
  /** Answers the next submission with a 500 (it could not read the archive). */
  failNextSubmit: false,
  /** Answers submissions 429 while its health still says accepting. */
  refuseSubmits: false,
  /** Refuses this many submissions at the connection, before reading anything. */
  refuseConnections: 0,
  /** Holds each submission this long before answering. */
  submitDelayMs: 0,
  posts: 0,
  /** Statuses the next downloads answer with, before the file. */
  downloadAnswers: [] as number[],
  /** How the next cancels fail before one succeeds: a status, or 'drop' for a broken connection. */
  deleteFailures: [] as Array<number | 'drop'>,
  jobs: new Map<string, FakeJob>(),
  received: [] as Array<{ bytes: Uint8Array; contentType: string; client: string }>,
  deletes: [] as string[],
  mp4: new Uint8Array(),
  reset() {
    this.accepting = true;
    this.down = false;
    this.failNextSubmit = false;
    this.refuseSubmits = false;
    this.refuseConnections = 0;
    this.submitDelayMs = 0;
    this.posts = 0;
    this.downloadAnswers = [];
    this.deleteFailures = [];
    this.jobs.clear();
    this.received = [];
    this.deletes = [];
    this.mp4 = new Uint8Array(randomBytes(9 * 1024 * 1024));
  },
  /** Every job it holds finishes now. */
  finish(status: FakeJob['status'] = 'succeeded') {
    for (const job of this.jobs.values()) if (job.status !== 'cancelled') job.status = status;
  },
  /** A restart: every job it held is gone. */
  restart() {
    this.jobs.clear();
  },
};

function ownerBound(response: Response): Response {
  response.headers.set('x-openmaic-render-owner-bound', '1');
  return response;
}

async function fakeRenderFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (render.down) throw new TypeError('fetch failed');
  const { pathname } = new URL(url);
  const method = init.method ?? 'GET';
  const headers = new Headers(init.headers);
  if (pathname === '/health') {
    return ownerBound(Response.json({ ok: true, accepting: render.accepting }));
  }
  if (pathname === '/owner-bound/render' && method === 'POST' && render.refuseConnections > 0) {
    render.refuseConnections -= 1;
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  }
  if (pathname === '/owner-bound/render' && method === 'POST') {
    render.posts += 1;
    if (!render.accepting || render.refuseSubmits) {
      return ownerBound(Response.json({ error: 'full', reason: 'queue_full' }, { status: 429 }));
    }
    const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
    if (render.submitDelayMs) await new Promise((r) => setTimeout(r, render.submitDelayMs));
    if (render.failNextSubmit) {
      render.failNextSubmit = false;
      return ownerBound(Response.json({ error: 'Internal Server Error' }, { status: 500 }));
    }
    const id = randomUUID();
    render.jobs.set(id, {
      owner: headers.get('x-openmaic-render-owner') ?? '',
      status: 'running',
      progress: 0.5,
    });
    render.received.push({
      bytes,
      contentType: headers.get('content-type') ?? '',
      client: headers.get('x-openmaic-client') ?? '',
    });
    return ownerBound(Response.json({ jobId: id }, { status: 202 }));
  }
  const match = pathname.match(/^\/owner-bound\/render\/([^/]+)(\/download)?$/);
  const job = match && render.jobs.get(match[1]!);
  if (!match || !job || job.owner !== headers.get('x-openmaic-render-owner')) {
    return ownerBound(Response.json({ error: 'Job not found' }, { status: 404 }));
  }
  if (method === 'DELETE') {
    const failure = render.deleteFailures.shift();
    if (failure === 'drop') throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    if (failure) return ownerBound(Response.json({ error: 'busy' }, { status: failure }));
    job.status = 'cancelled';
    render.deletes.push(match[1]!);
    return ownerBound(Response.json({ cancelled: true }));
  }
  if (match[2]) {
    const answer = render.downloadAnswers.shift();
    if (answer) {
      return ownerBound(
        new Response(null, {
          status: answer,
          headers: answer < 400 ? { location: 'https://storage.example/signed' } : {},
        }),
      );
    }
    return ownerBound(
      new Response(render.mp4, {
        headers: { 'content-type': 'video/mp4', 'content-length': String(render.mp4.byteLength) },
      }),
    );
  }
  return ownerBound(
    Response.json({
      jobId: match[1],
      status: job.status,
      progress: job.status === 'succeeded' ? 1 : job.progress,
      currentStage: 'capture',
      done: ['succeeded', 'failed', 'cancelled'].includes(job.status),
    }),
  );
}

const BODY = { courseId: 'course-1', name: '潮汐 Tides.mp4', fps: 60, quality: 'draft' } as const;

let serial = 0;
const newKey = () => `key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };

const partOf = (file: Buffer<ArrayBuffer>, number: number) =>
  file.subarray((number - 1) * RENDER_PART_BYTES, number * RENDER_PART_BYTES);

describe.skipIf(!process.env.PG_CONTRACT_URL)('video exports on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;
  let client: RuntimeClient;
  let runner: RenderQueueRunnerHandle | undefined;

  const register = async (bytes: number, as = client) =>
    (await as.registerRender({ idempotencyKey: newKey(), body: { ...BODY, bytes } })).resource.id;
  const put = (id: string, number: number, body: Buffer<ArrayBuffer>, as = client) =>
    as.putRenderPart({ id, number: String(number), body });
  const complete = (id: string, as = client) => as.completeRender({ id, idempotencyKey: newKey() });
  const cancel = (id: string, as = client) => as.cancelRender({ id, idempotencyKey: newKey() });
  const poll = (id: string, as = client) => as.getRenderSnapshot({ id });

  /** An archive registered, sent and queued. */
  async function submit(projectBytes = 64 * 1024, as = client) {
    const archive = Buffer.from(randomBytes(projectBytes));
    const jobId = await register(projectBytes, as);
    for (let number = 1; (number - 1) * RENDER_PART_BYTES < projectBytes; number += 1) {
      await put(jobId, number, partOf(archive, number), as);
    }
    await complete(jobId, as);
    return { jobId, archive };
  }

  const row = async (jobId: string) =>
    (await pool.query('SELECT * FROM render_jobs WHERE id = $1', [jobId])).rows[0] as
      | Record<string, unknown>
      | undefined;
  const storedParts = async (jobId: string) =>
    Number(
      (
        await pool.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM asset_prefixed_bytes WHERE prefix LIKE $1',
          [`render-jobs/${jobId}/%`],
        )
      ).rows[0]!.n,
    );

  beforeAll(async () => {
    resetRenderJobSchemaForTests();
    kernel = await bootKernel('openmaic_render_queue_test');
    pool = kernel.pool;
    client = kernel.as(OWNER);
  });

  beforeEach(async () => {
    render.reset();
    mocks.proxyFetch.mockReset();
    mocks.proxyFetch.mockImplementation(fakeRenderFetch);
    vi.stubEnv('RENDER_SERVICE_URL', RENDER_URL);
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '20');
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '0');
    await pool.query('DELETE FROM render_jobs').catch(() => undefined);
    await pool.query('DELETE FROM asset_prefixed_bytes');
  });

  afterEach(async () => {
    resetGenerationRunHooksForTests();
    vi.restoreAllMocks();
    mocks.externalBytes = null;
    mocks.beforePgWrite = null;
    await runner?.stop({ timeoutMs: 5000 });
    runner = undefined;
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await kernel?.close();
    resetRenderJobSchemaForTests();
  });

  it('queues, renders, downloads and then deletes everything the job stored', async () => {
    const { jobId, archive } = await submit(9 * 1024 * 1024);
    // Stored in 8 MiB parts in the job's own namespace, never as a course asset.
    expect(await storedParts(jobId)).toBe(2);
    expect((await pool.query('SELECT 1 FROM asset_blobs')).rowCount).toBe(0);
    expect(await poll(jobId)).toMatchObject({ status: 'queued', queuePosition: 0 });

    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    // The render service gets the archive in the form it knows.
    const received = render.received[0]!;
    const form = await new Response(received.bytes as Uint8Array<ArrayBuffer>, {
      headers: { 'content-type': received.contentType },
    }).formData();
    expect([form.get('fps'), form.get('quality'), form.get('format')]).toEqual([
      '60',
      'draft',
      'mp4',
    ]);
    const project = form.get('project') as File;
    expect(Buffer.from(await project.arrayBuffer()).equals(archive)).toBe(true);
    // One admission identity per job: owners are limited when they queue.
    expect(render.received[0]!.client).toBe(`render-queue:${jobId}`);
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('rendering'), UNTIL);

    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    const download = await client.getRenderContent({ id: jobId });
    expect(download.headers.get('content-type')).toBe('video/mp4');
    expect(download.headers.get('content-length')).toBe(String(render.mp4.byteLength));
    expect(download.headers.get('content-disposition')).toBe(
      `attachment; filename="__ Tides.mp4"; filename*=UTF-8''%E6%BD%AE%E6%B1%90%20Tides.mp4`,
    );
    expect(Buffer.from(await download.arrayBuffer()).equals(Buffer.from(render.mp4))).toBe(true);
    expect(await storedParts(jobId)).toBe(4);

    // The input goes once the job has finished...
    await sweepRenderJobs({
      ...(FAST as RenderQueueConfig),
      retentionMs: 3_600_000,
      staleUploadMs: 3_600_000,
    });
    expect(await storedParts(jobId)).toBe(2);
    expect((await client.getRenderContent({ id: jobId })).status).toBe(200);
    // ...and the MP4 and the row once the job expires.
    await sweepRenderJobs({
      ...(FAST as RenderQueueConfig),
      retentionMs: 0,
      staleUploadMs: 3_600_000,
    });
    expect(await storedParts(jobId)).toBe(0);
    expect(await row(jobId)).toBeUndefined();
  });

  it('keeps jobs in PostgreSQL while the only render service is not accepting', async () => {
    render.accepting = false;
    const first = await submit();
    const second = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(render.received).toHaveLength(0);
    expect(await poll(second.jobId)).toMatchObject({ status: 'queued', queuePosition: 1 });
    // The queue has room, so the export menu stays usable.
    expect(await client.listRenders()).toMatchObject({ available: true, accepting: true });

    render.accepting = true;
    // The fake records an archive before it answers 202, and the runner marks
    // the job sent only once the answer arrives: wait for the row, not the fake.
    await vi.waitFor(
      async () => expect((await row(first.jobId))?.status).not.toBe('queued'),
      UNTIL,
    );
    // The oldest job went first.
    expect(render.received[0]!.client).toBe(`render-queue:${first.jobId}`);
  });

  it('sends a job lost by the render service again, then fails it at the limit', async () => {
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('running'), UNTIL);

    render.restart(); // answers 404 for the job from now on
    await vi.waitFor(() => expect(render.received).toHaveLength(2), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.attempt).toBe(2), UNTIL);
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('rendering'), UNTIL);

    render.down = true; // unreachable past lostAfterMs, at the attempt limit
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('failed'), UNTIL);
    expect(await row(jobId)).toMatchObject({ error_code: 'RENDER_LOST', attempt: 2 });
    render.down = false;
    expect(await poll(jobId)).toMatchObject({ status: 'failed' });
  });

  it('fails a job the render service cannot take, without holding up the next one', async () => {
    render.failNextSubmit = true;
    const refused = await submit();
    const next = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => expect((await row(next.jobId))?.status).toBe('running'), UNTIL);
    expect(await row(refused.jobId)).toMatchObject({
      status: 'failed',
      error_code: 'RENDER_REJECTED',
    });
    expect(await poll(refused.jobId)).toMatchObject({ status: 'failed' });
    expect(render.received).toHaveLength(1);
  });

  it('waits for the next scan when the render service refuses a job its health admitted', async () => {
    render.refuseSubmits = true;
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: { ...FAST, scanIntervalMs: 200 } });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // About one attempt per scan, not a loop on the same row.
    expect(render.posts).toBeGreaterThanOrEqual(1);
    expect(render.posts).toBeLessThanOrEqual(8);
    expect((await row(jobId))?.status).toBe('queued');
  });

  it('cancels at the render service a job cancelled while its archive was on its way', async () => {
    render.submitDelayMs = 500;
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.posts).toBe(1), UNTIL);
    await cancel(jobId);
    await vi.waitFor(() => expect(render.deletes).toHaveLength(1), UNTIL);
    expect([...render.jobs.values()].map((job) => job.status)).toEqual(['cancelled']);
    expect((await row(jobId))?.status).toBe('cancelled');
  });

  it('retries a cancel the render service failed, holding the slot until it succeeds', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '1');
    render.deleteFailures = [503];
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('running'), UNTIL);
    const [renderJobId] = [...render.jobs.keys()];

    await cancel(jobId);
    await vi.waitFor(() => expect(render.deleteFailures).toEqual([]), UNTIL);
    // The 503 left the job cancelled here and still rendering there: it keeps
    // the id to cancel and the slot.
    expect(await row(jobId)).toMatchObject({ status: 'cancelled', render_job_id: renderJobId });
    expect(render.jobs.get(renderJobId!)?.status).toBe('running');
    expect(await refusal(register(10))).toMatchObject({ status: 429 });

    // Retried once the lease goes stale.
    await vi.waitFor(() => expect(render.deletes).toEqual([renderJobId]), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.render_job_id).toBeNull(), UNTIL);
    expect(render.jobs.get(renderJobId!)?.status).toBe('cancelled');
    await register(10);
  });

  it('holds the slot while a cancelled dispatch is waiting for its render-service id', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '1');
    let release!: () => void;
    const reply = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.proxyFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const response = await fakeRenderFetch(url, init);
      if (response.status === 202) await reply;
      return response;
    });
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    try {
      await vi.waitFor(() => expect(render.jobs.size).toBe(1), UNTIL);
      await cancel(jobId);
      expect(await row(jobId)).toMatchObject({ status: 'cancelled', render_job_id: null });
      expect(await refusal(register(10))).toMatchObject({ status: 429 });
    } finally {
      release();
    }
    await vi.waitFor(() => expect(render.deletes).toHaveLength(1), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.lease_worker_id).toBeNull(), UNTIL);
    await register(10);
  });

  it('keeps a job whose cancel is unconfirmed past its retention, still retrying', async () => {
    render.deleteFailures = [503, 503];
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('running'), UNTIL);
    const [renderJobId] = [...render.jobs.keys()];
    await cancel(jobId);
    await vi.waitFor(() => expect(render.deleteFailures).toEqual([503]), UNTIL);

    // Past its retention, the unconfirmed cancel keeps the row...
    const expire = () =>
      sweepRenderJobs({ ...(FAST as RenderQueueConfig), retentionMs: 0, staleUploadMs: 3_600_000 });
    await expire();
    expect(await row(jobId)).toMatchObject({ status: 'cancelled', render_job_id: renderJobId });
    // ...and the cancel is retried (this one fails too), then confirmed.
    await vi.waitFor(() => expect(render.deleteFailures).toEqual([]), UNTIL);
    await expire();
    expect(await row(jobId)).toBeDefined();
    await vi.waitFor(() => expect(render.deletes).toEqual([renderJobId]), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.render_job_id).toBeNull(), UNTIL);

    // Confirmed: the next sweep expires it as usual.
    await expire();
    expect(await row(jobId)).toBeUndefined();
  });

  it('retries the cancel of a job cancelled while its archive was on its way', async () => {
    render.submitDelayMs = 500;
    render.deleteFailures = ['drop'];
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.posts).toBe(1), UNTIL);
    await cancel(jobId);
    await vi.waitFor(() => expect(render.deleteFailures).toEqual([]), UNTIL);
    const [renderJobId] = [...render.jobs.keys()];
    expect((await row(jobId))?.render_job_id).toBe(renderJobId);
    await vi.waitFor(() => expect(render.deletes).toEqual([renderJobId]), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.render_job_id).toBeNull(), UNTIL);
  });

  it('sends again, as a counted attempt, a job accepted just before its worker died', async () => {
    const { jobId } = await submit();
    // The worker counted the attempt and the render service took the job, but
    // the worker died before it recorded the render service's id.
    const claim = (await claimRenderJob('dead-worker', { leaseTtlMs: 2000, dispatch: true }))!;
    expect(await beginRenderJobDispatch(claim.lease, 2)).toBe(1);
    await fakeRenderFetch(`${RENDER_URL}/owner-bound/render`, {
      method: 'POST',
      body: 'x',
      headers: { 'x-openmaic-render-owner': jobId },
    });

    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(2), UNTIL);
    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    expect((await row(jobId))?.attempt).toBe(2);
  });

  it('copies a finished MP4 again after a transient download error, without rendering it again', async () => {
    render.downloadAnswers = [503];
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    expect(render.received).toHaveLength(1);
    expect(render.downloadAnswers).toEqual([]);
    expect((await row(jobId))?.attempt).toBe(1);
  });

  it('fails, without rendering again, a job whose download answers with a redirect', async () => {
    render.downloadAnswers = [302];
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    render.finish();
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('failed'), UNTIL);
    expect(await row(jobId)).toMatchObject({ error_code: 'RENDER_FAILED', attempt: 1 });
    expect(render.received).toHaveLength(1);
  });

  it('takes over a job whose worker died and follows it to the end', async () => {
    const { jobId } = await submit();
    // A worker that dispatched the job and then died without a word.
    const claim = (await claimRenderJob('dead-worker', { leaseTtlMs: 2000, dispatch: true }))!;
    const accepted = await fakeRenderFetch(`${RENDER_URL}/owner-bound/render`, {
      method: 'POST',
      body: 'x',
      headers: { 'x-openmaic-render-owner': jobId },
    });
    const { jobId: renderJobId } = (await accepted.json()) as { jobId: string };
    expect(await markRenderJobDispatched(claim.lease, RENDER_URL, renderJobId)).toBe(true);

    runner = startRenderQueueRunner({ config: FAST });
    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    // Followed where it was, not sent again.
    expect(render.received).toHaveLength(1);
    expect((await row(jobId))?.lease_generation).toBe(2);
  });

  it('cancels a queued job, and a sent one at the render service too', async () => {
    render.accepting = false;
    const queued = await submit();
    await cancel(queued.jobId);
    expect(await poll(queued.jobId)).toMatchObject({ status: 'cancelled' });

    render.accepting = true;
    const sent = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => expect((await row(sent.jobId))?.status).toBe('running'), UNTIL);
    await cancel(sent.jobId);
    await vi.waitFor(() => expect(render.deletes).toHaveLength(1), UNTIL);
    await vi.waitFor(async () => expect((await row(sent.jobId))?.render_job_id).toBeNull(), UNTIL);
    expect(render.received).toHaveLength(1);
  });

  it('answers another owner as if the job did not exist', async () => {
    const { jobId } = await submit();
    const other = kernel.as(OTHER);
    for (const call of [
      () => poll(jobId, other),
      () => other.getRenderContent({ id: jobId }),
      () => cancel(jobId, other),
      () => complete(jobId, other),
      () => put(jobId, 1, Buffer.alloc(1), other),
      () => poll('unknown'),
    ]) {
      expect(await refusal(call())).toEqual(NOT_FOUND);
    }
    expect((await other.listRenders()).renders).toEqual([]);
    expect((await row(jobId))?.status).toBe('queued');
    // Nor is there a video before it is rendered.
    expect(await refusal(client.getRenderContent({ id: jobId }))).toEqual(NOT_FOUND);
  });

  it('finishes for the account an export a visitor started before signing in', async () => {
    // A visitor of its own: once claimed, it can write nothing more.
    const visitor = 'anon:5c3e7f10-8a9b-4c2d-9e1f-2a3b4c5d6e7f';
    const { jobId } = await submit(10, kernel.as(visitor));
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('running'), UNTIL);
    const claimed = await claimOwner(visitor, 'user:alice');
    expect(claimed).toMatchObject({ status: 'claimed', moved: { 'render-jobs': 1 } });

    // Another process takes the job over and still finds it at the render service.
    await runner.stop({ timeoutMs: 5000 });
    runner = startRenderQueueRunner({ config: FAST });
    const account = kernel.as('user:alice');
    expect((await account.listRenders()).renders).toMatchObject([
      { id: jobId, name: BODY.name, courseId: BODY.courseId },
    ]);
    render.finish();
    await vi.waitFor(
      async () => expect((await poll(jobId, account)).status).toBe('succeeded'),
      UNTIL,
    );
    expect(render.received).toHaveLength(1);
    expect((await account.getRenderContent({ id: jobId })).status).toBe(200);
  });

  it('keeps a job queued while the render service is too old to bind jobs to an owner', async () => {
    const { jobId } = await submit();
    let posts = 0;
    mocks.proxyFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return fakeRenderFetch(url, init);
      posts += 1;
      return Response.json({ jobId: 'unbound' }, { status: 202 });
    });
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(posts).toBeGreaterThan(1), UNTIL);
    expect(await row(jobId)).toMatchObject({ status: 'queued', render_job_id: null });
  });

  it('offers no export when the byte store has no isolated namespaces', async () => {
    mocks.externalBytes = { read: vi.fn(), write: vi.fn(), delete: vi.fn() };
    expect(await client.listRenders()).toEqual({ available: false, accepting: false, renders: [] });
    expect(await refusal(register(10))).toEqual({ status: 501, code: 'RENDER_UNAVAILABLE' });
  });

  it('offers no export without a render service, or while it does not answer', async () => {
    const { jobId } = await submit();
    render.down = true;
    expect(await client.listRenders()).toMatchObject({
      available: false,
      accepting: false,
      renders: [{ id: jobId }],
    });
    vi.stubEnv('RENDER_SERVICE_URL', '');
    expect(await client.listRenders()).toEqual({ available: false, accepting: false, renders: [] });
    expect(await refusal(register(10))).toEqual({ status: 501, code: 'RENDER_UNAVAILABLE' });
  });

  it('uses the default deployment limit of 20 when both limits are set to zero', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '0');
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '0');
    expect(await client.listRenders()).toMatchObject({ accepting: true });
    for (let i = 0; i < 20; i++) await submit(10);
    expect(await client.listRenders()).toMatchObject({ available: true, accepting: false });
    expect(await refusal(register(10))).toEqual({ status: 429, code: 'RENDER_QUEUE_FULL' });
  });

  it('skips host admission and its reads without a hook', async () => {
    const admit = vi.spyOn(exportHooks, 'admitExport');
    const query = vi.spyOn(pool, 'query');
    await register(10);
    expect(admit).not.toHaveBeenCalled();
    expect(query.mock.calls.map(([sql]) => String(sql)).join(' ')).not.toMatch(
      /FROM runtime_commands|AS owned/,
    );
  });

  it('asks only at registration and replays the accepted key even when full', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '1');
    const authorizeExport = vi.fn(async (_context: ExportContext) => ({ allow: true }) as const);
    configureGenerationRunHooks({ name: 'host', authorizeExport });
    const input = { idempotencyKey: newKey(), body: { ...BODY, bytes: 10 } };
    const first = await client.registerRender(input);
    const { id } = first.resource;
    expect(authorizeExport).toHaveBeenCalledWith({
      principal: expect.objectContaining({ ownerId: OWNER }),
      renderId: id,
      options: input.body,
      headers: expect.any(Headers),
    });
    expect(await client.registerRender(input)).toEqual({ ...first, duplicate: true });
    await put(id, 1, Buffer.alloc(10));
    await complete(id);
    await cancel(id);
    expect(authorizeExport).toHaveBeenCalledTimes(1);
  });

  it('leaves the previous upload and the key untouched on refusal', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '1');
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '1');
    const authorizeExport = vi
      .fn<() => Promise<ExportDecision>>()
      .mockResolvedValue({ allow: true });
    configureGenerationRunHooks({ name: 'host', authorizeExport });
    const previous = await register(10);
    authorizeExport.mockResolvedValueOnce({
      allow: false,
      status: 402,
      code: 'NO_CREDIT',
      message: 'Top up',
    });
    const input = { idempotencyKey: newKey(), body: { ...BODY, bytes: 10 } };
    await expect(client.registerRender(input)).rejects.toMatchObject({
      status: 402,
      code: 'NO_CREDIT',
      message: 'Top up',
    });
    expect((await client.listRenders()).renders).toMatchObject([
      { id: previous, status: 'uploading' },
    ]);
    expect((await client.registerRender(input)).duplicate).toBe(false);
    expect((await row(previous))?.status).toBe('cancelled');
  });

  it.each(['throws', 'times out', 'answers with an invalid code'])(
    'stores nothing when the host %s',
    async (failure) => {
      configureGenerationRunHooks({
        name: 'host',
        async authorizeExport() {
          if (failure === 'throws') throw new Error('host failed');
          if (failure === 'times out') return new Promise<never>(() => {});
          return { allow: false, status: 403, code: 'invalid', message: 'Refused' };
        },
      });
      expect(await refusal(register(10))).toEqual({ status: 500, code: 'INTERNAL_ERROR' });
      expect((await pool.query('SELECT id FROM render_jobs')).rows).toEqual([]);
    },
    10000,
  );

  it('refuses beyond the per-owner and deployment limits', async () => {
    const authorizeExport = vi.fn(async () => ({ allow: true }) as const);
    configureGenerationRunHooks({ name: 'host', authorizeExport });
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '1');
    await submit();
    expect(await refusal(register(10))).toEqual({ status: 429, code: 'ACTIVE_RENDER_LIMIT' });

    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '1');
    const other = kernel.as(OTHER);
    expect(await refusal(register(10, other))).toEqual({ status: 429, code: 'RENDER_QUEUE_FULL' });
    expect(await refusal(register(RENDER_ARCHIVE_MAX_BYTES + 1))).toEqual({
      status: 413,
      code: 'INVALID_SIZE',
    });
    vi.stubEnv('RENDER_SERVICE_URL', '');
    expect(await refusal(register(10))).toEqual({ status: 501, code: 'RENDER_UNAVAILABLE' });
    expect(authorizeExport).toHaveBeenCalledTimes(1);
  });

  it('lets an owner export again right after a cancel the render service has not confirmed', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '1');
    const { jobId } = await submit(10);
    await pool.query(
      `UPDATE render_jobs SET status = 'running', render_target = $2, render_job_id = 'r'
        WHERE id = $1`,
      [jobId, RENDER_URL],
    );
    await cancel(jobId);
    await submit(10);
    // It still holds a place of the deployment.
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '2');
    expect(await refusal(register(10, kernel.as(OTHER)))).toEqual({
      status: 429,
      code: 'RENDER_QUEUE_FULL',
    });
  });

  it('gives an upload nobody goes on with up for a new export of its owner', async () => {
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '1');
    const left = await register(10);
    const archive = Buffer.from(randomBytes(10));
    const next = await register(10);
    expect((await poll(left)).status).toBe('cancelled');
    expect(await refusal(put(left, 1, archive))).toEqual(NOT_FOUND);
    expect(await refusal(complete(left))).toEqual(NOT_FOUND);
    await put(next, 1, archive);
    await complete(next);
    expect((await poll(next)).status).toBe('queued');
  });

  it('takes the parts in order, each as often as it is sent', async () => {
    const archive = Buffer.from(randomBytes(RENDER_PART_BYTES + 100));
    const id = await register(archive.byteLength);
    expect(await poll(id)).toMatchObject({
      status: 'uploading',
      upload: { partBytes: RENDER_PART_BYTES, receivedParts: 0 },
    });
    const incomplete = { status: 409, code: 'UPLOAD_INCOMPLETE' };
    const invalid = { status: 400, code: 'INVALID_PART' };
    expect(await refusal(put(id, 2, partOf(archive, 2)))).toEqual(incomplete);
    expect(await refusal(put(id, 1, Buffer.alloc(10)))).toEqual(invalid);
    // Both at once, as when the answer to the first was lost.
    await Promise.all([put(id, 1, partOf(archive, 1)), put(id, 1, partOf(archive, 1))]);
    expect((await poll(id)).upload?.receivedParts).toBe(1);
    expect(await refusal(put(id, 1, Buffer.alloc(RENDER_PART_BYTES)))).toEqual(invalid);
    expect(await refusal(complete(id))).toEqual(incomplete);
    expect((await put(id, 2, partOf(archive, 2))).upload?.receivedParts).toBe(2);
    expect(await refusal(put(id, 3, Buffer.alloc(0)))).toEqual(invalid);
    expect(await storedParts(id)).toBe(2);
    await complete(id);
    // Completing it again changes nothing.
    await complete(id);
    expect((await poll(id)).status).toBe('queued');
    expect(await refusal(put(id, 2, partOf(archive, 2)))).toEqual(NOT_FOUND);
  });

  it('applies a command once per key, and tells the owner what changed', async () => {
    const notified = async (afterSeq?: number) =>
      framesUntil<NotificationFrame>(
        await client.streamNotifications(afterSeq === undefined ? { tail: true } : { afterSeq }),
        (frame) => frame.type === 'caught_up',
      );
    const caughtUp = (await notified()).at(-1)!;
    if (caughtUp.type !== 'caught_up') throw new Error(`Not caught up: ${caughtUp.type}`);
    const before = caughtUp.seq;
    const input = { idempotencyKey: newKey(), body: { ...BODY, bytes: 10 } };
    const first = await client.registerRender(input);
    const again = await client.registerRender(input);
    expect(again).toEqual({ ...first, duplicate: true });
    expect(first.resource.type).toBe('render');
    const id = first.resource.id;
    const cancelled = await cancel(id);
    expect(cancelled.seq).toBeGreaterThan(first.seq);
    // One that has ended stays as it is.
    expect((await cancel(id)).seq).toBe(cancelled.seq);
    expect(await notified(before)).toMatchObject([
      { resource: { type: 'render', id }, resourceSeq: cancelled.seq },
      { type: 'caught_up' },
    ]);

    const list = await client.listRenders();
    expect(Value.Check(RenderList, list)).toBe(true);
    expect(list.renders).toMatchObject([{ id, status: 'cancelled', seq: cancelled.seq }]);
    expect(list.renders[0]!.expiresAt).toBeGreaterThan(Date.now());
  });

  it('ends a stalled upload, and a sweep during a part write leaves no part behind', async () => {
    const jobId = await register(2 * RENDER_PART_BYTES);
    const sweep = (staleUploadMs: number) =>
      sweepRenderJobs({ ...(FAST as RenderQueueConfig), retentionMs: 3_600_000, staleUploadMs });
    // An upload still writing is left alone.
    await sweep(3_600_000);
    expect((await row(jobId))?.status).toBe('uploading');

    // A part is being written (recorded, bytes on their way) when the sweep
    // decides the upload is abandoned.
    let reached!: () => void;
    const writing = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    mocks.beforePgWrite = async () => {
      reached();
      await released;
    };
    const part = Buffer.from(randomBytes(RENDER_PART_BYTES));
    const sending = put(jobId, 1, part);
    await writing;
    const swept = sweep(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await sending;
    await swept;
    await sweep(0);

    expect(await row(jobId)).toMatchObject({ status: 'failed', error_code: 'UPLOAD_ABANDONED' });
    expect((await row(jobId))?.input_parts).toEqual([]);
    expect(await storedParts(jobId)).toBe(0);
    // A client that comes back cannot go on with it.
    expect(await refusal(put(jobId, 1, part))).toEqual(NOT_FOUND);
    expect(await poll(jobId)).toMatchObject({ status: 'failed', errorCode: 'UPLOAD_ABANDONED' });
  });

  it('records no part whose bytes failed to store', async () => {
    const jobId = await register(10);
    mocks.beforePgWrite = async () => {
      throw new Error('disk full');
    };
    expect(await refusal(put(jobId, 1, Buffer.alloc(10)))).toMatchObject({ status: 500 });
    expect((await row(jobId))?.input_parts).toEqual([]);
    expect(await storedParts(jobId)).toBe(0);
    // Sent again once the store works.
    mocks.beforePgWrite = null;
    await put(jobId, 1, Buffer.alloc(10));
    await complete(jobId);
  });

  it('sends a job queued by an earlier version as it was stored', async () => {
    const { jobId, archive } = await submit(100);
    await pool.query(
      `UPDATE render_jobs SET options = NULL, input_content_type = 'multipart/form-data; boundary=x'
        WHERE id = $1`,
      [jobId],
    );
    expect((await client.listRenders()).renders).toEqual([]);
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    expect(Buffer.from(render.received[0]!.bytes).equals(archive)).toBe(true);
    expect(render.received[0]!.contentType).toBe('multipart/form-data; boundary=x');
  });

  it('sends a job whose dispatches were refused at the connection, without counting them', async () => {
    render.refuseConnections = 2;
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    expect(render.refuseConnections).toBe(0);
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('running'), UNTIL);
    expect((await row(jobId))?.attempt).toBe(1);
    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
  });

  it('keeps copying a finished MP4 while its own storage fails, without rendering it again', async () => {
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    // Longer than lostAfterMs: an unreachable render service would count as lost by then.
    const failUntil = Date.now() + 4 * (FAST.lostAfterMs ?? 200);
    mocks.beforePgWrite = async (prefix) => {
      if (prefix.endsWith('/output/') && Date.now() < failUntil) throw new Error('disk full');
    };
    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    expect(Date.now()).toBeGreaterThanOrEqual(failUntil);
    expect(render.received).toHaveLength(1);
    expect((await row(jobId))?.attempt).toBe(1);
    const download = await client.getRenderContent({ id: jobId });
    expect(Buffer.from(await download.arrayBuffer()).equals(Buffer.from(render.mp4))).toBe(true);
  });

  it('keeps the parts in an object store and drops only the expired rows', async () => {
    const objects = new Map<string, Uint8Array>();
    const objectStore = (prefix = ''): AssetByteStore => ({
      writesOutsideRegistryDatabase: true,
      withPrefix: (more) => objectStore(prefix + more),
      write: async (hash, bytes) => void objects.set(prefix + hash, bytes),
      read: async (hash) => objects.get(prefix + hash) ?? null,
      delete: async (hash) => void objects.delete(prefix + hash),
    });
    mocks.externalBytes = objectStore();
    const { jobId } = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(render.received).toHaveLength(1), UNTIL);
    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    const download = await client.getRenderContent({ id: jobId });
    expect(Buffer.from(await download.arrayBuffer()).equals(Buffer.from(render.mp4))).toBe(true);
    const stored = objects.size;
    expect(stored).toBeGreaterThanOrEqual(3);

    await sweepRenderJobs({
      ...(FAST as RenderQueueConfig),
      retentionMs: 0,
      staleUploadMs: 3_600_000,
    });
    expect(await row(jobId)).toBeUndefined();
    expect(objects.size).toBe(stored);
    expect(await storedParts(jobId)).toBe(0);
  });
});
