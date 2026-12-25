/**
 * What the export routes decide before the queue: whether a render service is
 * configured, the shape and declared size of the upload, and that the headers
 * of the owner resolution reach the browser. The queue behind them is covered
 * on PostgreSQL (`tests/server/render-queue.pg.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  submitQueuedRender: vi.fn(),
  readQueuedRender: vi.fn(),
  cancelQueuedRender: vi.fn(),
  downloadQueuedRender: vi.fn(),
}));
vi.mock('@/lib/server/render-queue/routes', () => mocks);
vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    (_req: NextRequest, headers: Headers) => {
      for (const cookie of COOKIES) headers.append('Set-Cookie', cookie);
      return 'owner-a';
    },
  ),
);

import { POST } from '@/app/api/export-video/render/route';
import { DELETE as CANCEL, GET as POLL } from '@/app/api/export-video/render/[jobId]/route';
import { GET as DOWNLOAD } from '@/app/api/export-video/render/[jobId]/download/route';

const COOKIES = ['anonymous_id=first; Path=/', 'host_session=second; Path=/'];
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;

function upload(headers?: HeadersInit) {
  const form = new FormData();
  form.set('project', new Blob(['project fixture']), 'project.zip');
  return new NextRequest('http://localhost/api/export-video/render', {
    method: 'POST',
    body: form,
    headers,
  });
}

const jobRequest = (method = 'GET') =>
  new NextRequest('http://localhost/api/export-video/render/job-1', { method });
const context = { params: Promise.resolve({ jobId: 'job-1' }) };

describe('video export routes', () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) {
      mock.mockReset().mockImplementation(async () => Response.json({ success: true }));
    }
    vi.stubEnv('RENDER_SERVICE_URL', 'http://render-service:9000');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('queues a multipart upload for the owner, under the size limit', async () => {
    const response = await POST(upload());
    expect(response.status).toBe(200);
    expect(mocks.submitQueuedRender).toHaveBeenCalledWith(
      expect.any(NextRequest),
      expect.any(ReadableStream),
      'owner-a',
      MAX_UPLOAD_BYTES,
    );
  });

  it('answers 501 without a configured render service', async () => {
    vi.stubEnv('RENDER_SERVICE_URL', '');
    expect((await POST(upload())).status).toBe(501);
    expect(mocks.submitQueuedRender).not.toHaveBeenCalled();
  });

  it('refuses a declared oversize and a body that is not a form', async () => {
    const oversize = await POST(upload({ 'content-length': String(MAX_UPLOAD_BYTES + 1) }));
    expect(oversize.status).toBe(413);
    const raw = await POST(
      new NextRequest('http://localhost/api/export-video/render', { method: 'POST', body: 'zip' }),
    );
    expect(raw.status).toBe(400);
    expect(mocks.submitQueuedRender).not.toHaveBeenCalled();
  });

  it('asks the queue for the owner, and hands the cookies of the owner resolution on', async () => {
    const responses = [
      await POST(upload()),
      await POLL(jobRequest(), context),
      await CANCEL(jobRequest('DELETE'), context),
      await DOWNLOAD(jobRequest(), context),
    ];
    for (const response of responses) {
      expect(response.headers.getSetCookie()).toEqual(COOKIES);
    }
    expect(mocks.readQueuedRender).toHaveBeenCalledWith('job-1', 'owner-a');
    expect(mocks.cancelQueuedRender).toHaveBeenCalledWith('job-1', 'owner-a');
    expect(mocks.downloadQueuedRender).toHaveBeenCalledWith('job-1', 'owner-a');
  });
});
