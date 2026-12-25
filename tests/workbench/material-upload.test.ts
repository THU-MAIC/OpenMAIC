// @vitest-environment jsdom
/**
 * One file sent over the Runtime contract, by a browser whose connection comes
 * and goes. The Runtime here keeps what it receives, answered or not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { uploadMaterialFile } from '@/lib/workbench/material-upload';
import { UploadRefusedError } from '@/lib/workbench/upload-refused';

const PART = 4;
const BYTES = 'abcdefghij';
const FILE = new File([BYTES], 'lesson.pdf', { type: 'application/pdf' });

/** `deaf`: the request arrives, its answer does not. */
let connection: 'up' | 'down' | 'deaf' | 'stalled';
let refusal: { path: string; status: number; code: string } | undefined;
let requests: { method: string; path: string; key: string | null }[];
let received: Map<number, string>;

const json = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });

function serve(method: string, path: string, body: unknown): { status: number; text: string } {
  if (refusal && path.endsWith(refusal.path)) {
    return json({ error: { code: refusal.code, message: 'x' } }, refusal.status);
  }
  const part = /\/parts\/(\d+)$/.exec(path);
  if (part) {
    received.set(Number(part[1]), new TextDecoder().decode(body as ArrayBuffer));
    return json({ number: Number(part[1]), bytes: 1, sha256: 'x' });
  }
  if (path.endsWith('/snapshot')) {
    const complete = requests.some((request) => request.path.endsWith('/complete'));
    const upload = { partBytes: PART, expiresAt: 0, parts: [] };
    return json({ id: 'm1', processing: 'pending', ...(complete ? {} : { upload }) });
  }
  return json({ resource: { type: 'material', id: 'm1' }, duplicate: false }, 202);
}

const paths = () => requests.map(({ method, path }) => `${method} ${path.slice('/api/v1'.length)}`);
const sentTo = (end: string) => requests.filter(({ path }) => path.endsWith(end));

class FakeXhr {
  status = 0;
  responseText = '';
  upload: { onprogress?: (event: { loaded: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  private url = '';
  private method = '';
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader() {}
  abort() {
    queueMicrotask(() => this.onabort?.());
  }
  send(body: ArrayBuffer) {
    if (connection === 'stalled') return;
    queueMicrotask(() => {
      if (connection === 'down') return this.onerror?.();
      requests.push({ method: this.method, path: this.url, key: null });
      this.upload.onprogress?.({ loaded: body.byteLength / 2 });
      const answer = serve(this.method, this.url, body);
      if (connection === 'deaf') return this.onerror?.();
      this.status = answer.status;
      this.responseText = answer.text;
      this.onload?.();
    });
  }
}

const online = (value: boolean) => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value });
  if (value) window.dispatchEvent(new Event('online'));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  connection = 'up';
  refusal = undefined;
  requests = [];
  received = new Map();
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      if (connection === 'down' || connection === 'stalled') throw new TypeError('Failed to fetch');
      const key = new Headers(init.headers).get('idempotency-key');
      requests.push({ method: init.method!, path, key });
      const answer = serve(init.method!, path, undefined);
      if (connection === 'deaf') throw new TypeError('Failed to fetch');
      return new Response(answer.text, { status: answer.status });
    }),
  );
});

afterEach(() => {
  online(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The outcome, once it is there. */
function start(options: Parameters<typeof uploadMaterialFile>[1] = {}) {
  const upload = { result: undefined as unknown, error: undefined as unknown };
  void uploadMaterialFile(FILE, options).then(
    (result) => (upload.result = result),
    (error) => (upload.error = error),
  );
  return upload;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const whole = () =>
  [...received]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join('');

describe('uploading a file', () => {
  it('registers it, sends its parts in order and completes it', async () => {
    const sent: number[] = [];
    const upload = start({ mimeType: 'application/pdf', onProgress: (share) => sent.push(share) });
    await pass(100);
    expect(upload.result).toMatchObject({ id: 'm1', processing: 'pending' });
    expect(paths()).toEqual([
      'POST /materials',
      'GET /materials/m1/snapshot',
      'PUT /materials/m1/parts/1',
      'PUT /materials/m1/parts/2',
      'PUT /materials/m1/parts/3',
      'POST /materials/m1/complete',
      'GET /materials/m1/snapshot',
    ]);
    expect(whole()).toBe(BYTES);
    expect(sent).toEqual([0.2, 0.4, 0.6, 0.8, 0.9, 1]);
  });

  it('goes on by itself from the part it had reached once the network is back', async () => {
    const upload = start({
      onProgress: (share) => {
        if (share === 0.4 && connection === 'up') {
          connection = 'down';
          online(false);
        }
      },
    });
    // Far longer than a request is tried for while online.
    await pass(10 * 60_000);
    expect(upload).toEqual({ result: undefined, error: undefined });
    connection = 'up';
    online(true);
    await pass(100);
    expect(upload.result).toMatchObject({ id: 'm1' });
    expect(whole()).toBe(BYTES);
    expect(sentTo('/parts/1')).toHaveLength(1);
    expect(sentTo('/api/v1/materials')).toHaveLength(1);
  });

  it('repeats a command whose answer was lost with the same key', async () => {
    connection = 'deaf';
    const upload = start();
    await pass(10);
    connection = 'up';
    await pass(2_000);
    expect(upload.result).toMatchObject({ id: 'm1' });
    const registered = sentTo('/api/v1/materials');
    expect(registered).toHaveLength(2);
    expect(registered[0]!.key).toBe(registered[1]!.key);
  });

  it('sends a part again that no longer moves', async () => {
    const upload = start({ onProgress: (share) => share === 0.4 && (connection = 'stalled') });
    await pass(20_000);
    connection = 'up';
    expect(upload.result).toBeUndefined();
    await pass(20_000);
    expect(upload.result).toMatchObject({ id: 'm1' });
    expect(whole()).toBe(BYTES);
  });

  it('waits for a Runtime that is starting again', async () => {
    refusal = { path: '/complete', status: 503, code: 'RUNTIME_UNAVAILABLE' };
    const upload = start();
    await pass(5_000);
    expect(upload).toEqual({ result: undefined, error: undefined });
    refusal = undefined;
    await pass(10_000);
    expect(upload.result).toMatchObject({ id: 'm1' });
  });

  it('gives up after a minute without an answer while online', async () => {
    connection = 'down';
    const upload = start();
    await pass(50_000);
    expect(upload.error).toBeUndefined();
    await pass(20_000);
    expect(upload.error).toBeInstanceOf(TypeError);
  });

  it('gives a refused upload up on the server too, without another try', async () => {
    refusal = { path: '/parts/2', status: 507, code: 'ASSET_QUOTA_EXCEEDED' };
    const upload = start();
    await pass(100);
    expect(upload.error).toMatchObject({ status: 507, code: 'ASSET_QUOTA_EXCEEDED' });
    expect(sentTo('/parts/2')).toHaveLength(1);
    expect(paths().at(-1)).toBe('POST /materials/m1/delete');
  });

  it.each([
    [402, 'NO_PLAN', true],
    // The same status as a limit of the server, for a reason of the host's own.
    [429, 'PLAN_LIMIT', true],
    [413, 'INVALID_SIZE', false],
    [415, 'UNSUPPORTED_TYPE', false],
    [429, 'MATERIAL_QUOTA_EXCEEDED', false],
    [500, 'UPLOAD_CHECK_FAILED', false],
  ])(
    'tells a refusal only its message explains from the others: %i %s',
    async (status, code, host) => {
      const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      refusal = { path: '/materials', status, code };
      const upload = start();
      await pass(100);
      expect(upload.error).toMatchObject({ status, code, message: 'x' });
      expect(upload.error instanceof UploadRefusedError).toBe(host);
      // What the host wrote is for whoever looks into it.
      expect(logged).toHaveBeenCalledTimes(host ? 1 : 0);
      logged.mockRestore();
      expect(requests).toHaveLength(1);
    },
  );

  it('stops when it is cancelled, and gives it up', async () => {
    const abort = new AbortController();
    const upload = start({
      signal: abort.signal,
      onProgress: (share) => share === 0.4 && abort.abort(),
    });
    await pass(100);
    expect(upload.error).toMatchObject({ name: 'AbortError' });
    expect(received.has(2)).toBe(false);
    expect(paths().at(-1)).toBe('POST /materials/m1/delete');
  });
});
