/**
 * Video exports on PostgreSQL: the `exports` resource over the Runtime's HTTP
 * entry, the runner that sends queued jobs to the render service and follows
 * them, and the sweep that deletes what they stored. The render service is a
 * fake behind `proxyFetch`; everything else is real, the byte store included
 * (no bucket, so parts land in `asset_prefixed_bytes`).
 */
import { randomBytes, randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  lookup: vi.fn(),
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
vi.mock('node:dns/promises', async (original) => ({
  ...(await original<typeof import('node:dns/promises')>()),
  lookup: mocks.lookup,
}));
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch: mocks.proxyFetch }));

import { writeRenderParts } from '@/lib/server/render-queue/bytes';
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import {
  createRenderJob,
  appendRenderInputPart,
  renderQueuePersistence,
} from '@/lib/server/render-queue/store';
import { RuntimeApiError, type RuntimeClient } from '@/runtime/contract/generated/sdk';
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

import { bootKernel, type Kernel } from '../kernel/server/_kernel';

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
    return ownerBound(Response.json({ ok: true, sourceVersion: 1, accepting: render.accepting }));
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

describe.skipIf(!process.env.PG_CONTRACT_URL)('video exports on PostgreSQL', () => {
  let kernel: Kernel;
  let pool: Pool;
  let client: RuntimeClient;
  let runner: RenderQueueRunnerHandle | undefined;

  const cancel = (id: string, as = client) => as.cancelExport({ id, idempotencyKey: newKey() });
  const poll = (id: string, as = client) => as.getExportSnapshot({ id });

  // Start at the durable checkpoint. Course-export tests exercise packaging.
  const register = async (ownerId = OWNER) =>
    createRenderJob(pool, {
      id: randomUUID(),
      ownerId,
      kind: 'video',
      options: { ...BODY, format: 'video' },
      ...renderQueueConfig(),
    });
  async function submit(size = 64 * 1024, ownerId = OWNER) {
    const archive = Buffer.from(randomBytes(size));
    const job = await register(ownerId);
    if ('refused' in job) throw new Error(job.refused);
    const jobId = job.id;
    await writeRenderParts(
      jobId,
      (async function* () {
        yield archive;
      })(),
      async (part, _bytes, tx) => {
        await appendRenderInputPart(tx, jobId, part);
        return true;
      },
      'input',
    );
    await pool.query("UPDATE render_jobs SET status='queued',notices=$2 WHERE id=$1", [
      jobId,
      { missingMedia: 0, unavailableHosts: [] },
    ]);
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
    await renderQueuePersistence();
  });

  beforeEach(async () => {
    render.reset();
    mocks.lookup.mockReset();
    vi.stubEnv('RENDER_SERVICE_PODS_URL', undefined);
    mocks.proxyFetch.mockReset();
    mocks.proxyFetch.mockImplementation(fakeRenderFetch);
    vi.stubEnv('RENDER_SERVICE_URL', RENDER_URL);
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS', '20');
    vi.stubEnv('RENDER_QUEUE_MAX_JOBS_PER_OWNER', '0');
    await pool.query('DELETE FROM render_jobs').catch(() => undefined);
    await pool.query('DELETE FROM asset_prefixed_bytes');
  });

  afterEach(async () => {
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

  describe.each([null, { ...BODY, bytes: 65536 }])(
    'video rows written before export formats (%j)',
    (options) => {
      async function useLegacyOptions(jobId: string) {
        await pool.query(
          'UPDATE render_jobs SET options=$2, notices=NULL, source=NULL WHERE id=$1',
          [jobId, options],
        );
      }

      it('fails a queued upload before trying to rebuild its input', async () => {
        const { jobId: id } = await submit();
        await useLegacyOptions(id);
        runner = startRenderQueueRunner({ config: FAST });
        await vi.waitFor(
          async () =>
            expect(await poll(id)).toMatchObject({
              format: 'video',
              status: 'failed',
              errorCode: 'RENDER_FAILED',
            }),
          UNTIL,
        );
        expect(await storedParts(id)).toBe(1);
        expect(render.received).toHaveLength(0);
      });

      it('finishes an already dispatched job and lists and downloads its MP4', async () => {
        const { jobId: id } = await submit();
        runner = startRenderQueueRunner({ config: FAST });
        await vi.waitFor(async () => expect((await poll(id)).status).toBe('exporting'), UNTIL);
        await runner.stop({ timeoutMs: 5000 });
        await useLegacyOptions(id);
        render.finish();
        runner = startRenderQueueRunner({ config: FAST });
        await vi.waitFor(async () => expect((await poll(id)).status).toBe('succeeded'), UNTIL);
        const name = options?.name ?? `${id}.mp4`;
        expect((await client.listExports()).exports).toMatchObject([
          { id, name, courseId: options?.courseId ?? id, format: 'video', status: 'succeeded' },
        ]);
        const download = await client.getExportContent({ id });
        expect(download.headers.get('content-disposition')).toContain(encodeURIComponent(name));
        expect(Buffer.from(await download.arrayBuffer()).equals(Buffer.from(render.mp4))).toBe(
          true,
        );
      });
    },
  );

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
    const project = form.get('source') as File;
    expect(Buffer.from(await project.arrayBuffer()).equals(archive)).toBe(true);
    // One admission identity per job: owners are limited when they queue.
    expect(render.received[0]!.client).toBe(`render-queue:${jobId}`);
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('exporting'), UNTIL);

    render.finish();
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('succeeded'), UNTIL);
    const download = await client.getExportContent({ id: jobId });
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
    expect((await client.getExportContent({ id: jobId })).status).toBe(200);
    // ...and the MP4 and the row once the job expires.
    await sweepRenderJobs({
      ...(FAST as RenderQueueConfig),
      retentionMs: 0,
      staleUploadMs: 3_600_000,
    });
    expect(await storedParts(jobId)).toBe(0);
    expect(await row(jobId)).toBeUndefined();
  });

  it('waits without spending an attempt when discovery fails, returns nothing or finds only busy replicas', async () => {
    vi.stubEnv('RENDER_SERVICE_PODS_URL', 'http://replicas:9000');
    const { jobId } = await submit();
    mocks.lookup.mockRejectedValueOnce(new Error('DNS unavailable')).mockResolvedValue([]);
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(() => expect(mocks.lookup.mock.calls.length).toBeGreaterThan(2), UNTIL);
    expect(mocks.proxyFetch).not.toHaveBeenCalled();
    render.accepting = false;
    mocks.lookup.mockResolvedValue([{ address: '192.0.2.1' }, { address: '192.0.2.2' }]);
    await vi.waitFor(
      () => expect(mocks.proxyFetch.mock.calls.length).toBeGreaterThanOrEqual(2),
      UNTIL,
    );
    expect(await row(jobId)).toMatchObject({ status: 'queued', attempt: 0, lease_worker_id: null });
    render.accepting = true;
    await vi.waitFor(
      async () => expect(await row(jobId)).toMatchObject({ attempt: 1, status: 'running' }),
      UNTIL,
    );
  });

  it('pins concurrent exports across lease takeover and redispatches only the lost one', async () => {
    vi.stubEnv('RENDER_SERVICE_PODS_URL', 'http://replicas:9000/');
    const a = 'http://192.0.2.1:9000';
    const b = 'http://[2001:db8::2]:9000';
    mocks.lookup.mockResolvedValue([{ address: '2001:db8::2' }, { address: '192.0.2.1' }]);
    const first = await submit();
    const second = await submit();
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => {
      expect(await row(first.jobId)).toMatchObject({ render_target: a, status: 'running' });
      expect(await row(second.jobId)).toMatchObject({ render_target: b, status: 'running' });
    }, UNTIL);
    await runner.stop();
    mocks.lookup.mockResolvedValue([{ address: '2001:db8::2' }]);
    const lostId = (await row(first.jobId))!.render_job_id;
    const heldId = (await row(second.jobId))!.render_job_id;
    mocks.proxyFetch.mockClear();
    mocks.proxyFetch.mockImplementation((url: string, init: RequestInit) => {
      if (url.startsWith(a)) throw new TypeError('connection refused');
      return fakeRenderFetch(url, init);
    });
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(
      async () =>
        expect(await row(first.jobId)).toMatchObject({
          render_target: b,
          attempt: 2,
          status: 'running',
        }),
      UNTIL,
    );
    render.finish();
    await vi.waitFor(async () => {
      expect(await row(first.jobId)).toMatchObject({ status: 'succeeded', attempt: 2 });
      expect(await row(second.jobId)).toMatchObject({ status: 'succeeded', attempt: 1 });
    }, UNTIL);
    const urls = mocks.proxyFetch.mock.calls.map(([url]) => url);
    expect(urls).toContain(a + '/owner-bound/render/' + lostId);
    expect(urls).toContain(b + '/owner-bound/render/' + heldId + '/download');
    expect(urls).toContain(
      b + '/owner-bound/render/' + (await row(first.jobId))!.render_job_id + '/download',
    );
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
    expect(await client.listExports()).toMatchObject({ videoAvailable: true });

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
    await vi.waitFor(async () => expect((await poll(jobId)).status).toBe('exporting'), UNTIL);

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
    expect(await register()).toEqual({ refused: 'QUEUE_FULL' });

    // Retried once the lease goes stale.
    await vi.waitFor(() => expect(render.deletes).toEqual([renderJobId]), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.render_job_id).toBeNull(), UNTIL);
    expect(render.jobs.get(renderJobId!)?.status).toBe('cancelled');
    expect(await register()).toHaveProperty('id');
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
      expect(await register()).toEqual({ refused: 'QUEUE_FULL' });
    } finally {
      release();
    }
    await vi.waitFor(() => expect(render.deletes).toHaveLength(1), UNTIL);
    await vi.waitFor(async () => expect((await row(jobId))?.lease_worker_id).toBeNull(), UNTIL);
    expect(await register()).toHaveProperty('id');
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
      () => other.getExportContent({ id: jobId }),
      () => cancel(jobId, other),

      () => poll('unknown'),
    ]) {
      expect(await refusal(call())).toEqual(NOT_FOUND);
    }
    expect((await other.listExports()).exports).toEqual([]);
    expect((await row(jobId))?.status).toBe('queued');
    // Nor is there a video before it is rendered.
    expect(await refusal(client.getExportContent({ id: jobId }))).toEqual(NOT_FOUND);
  });

  it('finishes for the account an export a visitor started before signing in', async () => {
    // A visitor of its own: once claimed, it can write nothing more.
    const visitor = 'anon:5c3e7f10-8a9b-4c2d-9e1f-2a3b4c5d6e7f';
    const { jobId } = await submit(10, visitor);
    runner = startRenderQueueRunner({ config: FAST });
    await vi.waitFor(async () => expect((await row(jobId))?.status).toBe('running'), UNTIL);
    const claimed = await claimOwner(visitor, 'user:alice');
    expect(claimed).toMatchObject({ status: 'claimed', moved: { 'render-jobs': 1 } });

    // Another process takes the job over and still finds it at the render service.
    await runner.stop({ timeoutMs: 5000 });
    runner = startRenderQueueRunner({ config: FAST });
    const account = kernel.as('user:alice');
    expect((await account.listExports()).exports).toMatchObject([
      { id: jobId, name: BODY.name, courseId: BODY.courseId },
    ]);
    render.finish();
    await vi.waitFor(
      async () => expect((await poll(jobId, account)).status).toBe('succeeded'),
      UNTIL,
    );
    expect(render.received).toHaveLength(1);
    expect((await account.getExportContent({ id: jobId })).status).toBe(200);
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
    const download = await client.getExportContent({ id: jobId });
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
    const download = await client.getExportContent({ id: jobId });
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
