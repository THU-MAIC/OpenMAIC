/**
 * What the HTTP transport does around a handler: reading and checking the
 * request, encoding a stream, and letting go of it. The handlers are stand-ins.
 */
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getDefaultHighWaterMark } from 'node:stream';

import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostErrorCode, operations } from '@/runtime/contract';
import {
  createRuntimeClient,
  encodePrincipal,
  readFrames,
  type GenerationStreamFrame,
} from '@/runtime/contract/generated/sdk';
import {
  json,
  refuse,
  type HandlerTable,
  type OperationFrame,
  type RuntimeRequestContext,
  type StreamItem,
} from '@/runtime/server/handler';
import { listen, type RuntimeListener } from '@/runtime/server/http';
import { serviceKeyIdentity } from '@/runtime/server/service-key';
import { sendSse } from '@/runtime/server/sse';
import { MAX_COMMAND_BODY_BYTES, MAX_START_BODY_BYTES } from '@/lib/server/generation/run/input';

const TOKEN = 'local-token-for-tests';
const SERVICE_KEY = 's'.repeat(40);
const RUN = '/v1/generations/run-AAAAAAAAAAAAAAAA';
const UNTIL = { timeout: 5_000, interval: 10 };
const itOnPosix = it.skipIf(process.platform === 'win32');

type Item = StreamItem<OperationFrame<'streamGenerationEvents'>>;

const event = (seq: number, text = ''): Item => ({
  frame: {
    generationId: 'run-AAAAAAAAAAAAAAAA',
    seq,
    ts: 1_767_225_600_000,
    type: 'research_sources',
    data: { text },
    phase: 'backlog',
  },
  cursor: seq,
});

let listener: RuntimeListener | undefined;

async function serve(handlers: HandlerTable): Promise<string> {
  listener = await listen(
    {
      authenticator: {
        localToken: TOKEN,
        localOwner: () => ({
          ownerId: 'local',
          kind: 'user',
          roles: new Set(),
          assurance: 'verified',
        }),
        identity: serviceKeyIdentity(SERVICE_KEY),
      },
      handlers,
    },
    '127.0.0.1',
    0,
  );
  return `http://127.0.0.1:${listener.address.port}`;
}

afterEach(async () => {
  await listener?.close();
  listener = undefined;
});

function send(base: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${TOKEN}`);
  return fetch(base + path, { ...init, headers });
}

const post = (base: string, body: BodyInit, headers: Record<string, string> = {}) =>
  send(base, '/v1/generations', {
    method: 'POST',
    headers: { 'idempotency-key': 'k', ...headers },
    body,
    // What `fetch` asks for a streamed body.
    ...({ duplex: 'half' } as object),
  });

/** The answer to a body of `length` bytes that is announced and never sent. */
const declare = (base: string, method: string, path: string, length: number) =>
  new Promise<number>((resolve, reject) => {
    const headers = {
      authorization: `Bearer ${TOKEN}`,
      'idempotency-key': 'k',
      'content-length': length,
    };
    const req = httpRequest(base + path, { method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode!);
      req.destroy();
    });
    req.on('error', reject);
    req.flushHeaders();
  });

describe('a command request', () => {
  const start = vi.fn(async (context: RuntimeRequestContext<'startGeneration'>) =>
    json<'startGeneration'>(202, {
      idempotencyKey: context.idempotencyKey,
      duplicate: false,
      resource: { type: 'generation', id: 'run-AAAAAAAAAAAAAAAA' },
      seq: 1,
    }),
  );

  afterEach(() => void start.mockClear());

  it('reaches its handler checked, and without the credentials that let it in', async () => {
    const base = await serve({ startGeneration: start });
    const response = await post(base, JSON.stringify({ requirement: 'Teach' }), {
      authorization: `Bearer ${SERVICE_KEY}`,
      'x-openmaic-principal': encodePrincipal({
        ownerId: 'user-7',
        kind: 'user',
        roles: [],
        assurance: 'verified',
      }),
      'x-forwarded-for': '203.0.113.9',
    });
    expect(response.status).toBe(202);
    const context = start.mock.calls[0]![0];
    expect(context).toMatchObject({
      body: { requirement: 'Teach' },
      idempotencyKey: 'k',
      caller: { channel: 'service', principal: { ownerId: 'user-7' } },
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    expect(context.headers).not.toHaveProperty('authorization');
    expect(context.headers).not.toHaveProperty('x-openmaic-principal');
  });

  it.each([
    ['no key', undefined],
    ['a key with a space', 'a key'],
    ['a key that is too long', 'k'.repeat(129)],
  ])('answers 400 for %s', async (_, key) => {
    const base = await serve({ startGeneration: start });
    const response = await send(base, '/v1/generations', {
      method: 'POST',
      headers: key === undefined ? {} : { 'idempotency-key': key },
      body: JSON.stringify({ requirement: 'Teach' }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('INVALID_REQUEST');
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', '{"requirement": "s3cret'],
    ['nothing', ''],
    ['another shape', JSON.stringify({ requirement: ['s3cret'] })],
    ['a wrong value inside', JSON.stringify({ requirement: 'Teach', outlineReview: 's3cret' })],
  ])('answers 400 for a body with %s, without repeating it', async (_, body) => {
    const base = await serve({ startGeneration: start });
    const response = await post(base, body);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text).error.code).toBe('INVALID_REQUEST');
    expect(text).not.toContain('s3cret');
    expect(start).not.toHaveBeenCalled();
  });

  it('answers 413 for a declared length over the limit, before the body arrives', async () => {
    const base = await serve({ startGeneration: start });
    const status = await declare(base, 'POST', '/v1/generations', MAX_START_BODY_BYTES + 1);
    expect(status).toBe(413);
  });

  // Windows drops an answer that arrives before the reset of a connection with
  // unread data, so the client there sees ECONNRESET and no 413.
  itOnPosix('stops reading a body without a length once it passes the limit', async () => {
    const base = await serve({ startGeneration: start });
    let written = 0;
    const answer = await new Promise<{ status: number; code: string }>((resolve, reject) => {
      const req = httpRequest(
        `${base}/v1/generations`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'idempotency-key': 'k' },
        },
        async (res) => {
          let text = '';
          for await (const chunk of res) text += chunk;
          clearInterval(timer);
          resolve({ status: res.statusCode!, code: JSON.parse(text).error.code });
        },
      );
      // The runtime closes the connection on a body it stopped reading.
      req.on('error', (error) => (written > MAX_START_BODY_BYTES ? undefined : reject(error)));
      const chunk = 'a'.repeat(16 * 1024);
      // Never ends the body: only a cap applied while reading can answer.
      const timer = setInterval(() => {
        if (req.destroyed) return;
        req.write(chunk);
        written += chunk.length;
      }, 1);
    });
    expect(answer).toEqual({ status: 413, code: 'INVALID_REQUEST' });
    expect(start).not.toHaveBeenCalled();
  });

  it('caps bodies where the web routes do', () => {
    expect(operations.startGeneration.maxBodyBytes).toBe(MAX_START_BODY_BYTES);
    expect(operations.confirmGenerationOutline.maxBodyBytes).toBe(MAX_COMMAND_BODY_BYTES);
    expect(operations.retryGeneration.maxBodyBytes).toBe(MAX_COMMAND_BODY_BYTES);
  });

  it('keeps its own headers when a refusal brings some', async () => {
    const base = await serve({
      startGeneration: async () =>
        refuse(429, hostErrorCode('QUOTA'), 'Later', { 'retry-after': '9', 'content-length': '2' }),
    });
    const response = await post(base, JSON.stringify({ requirement: 'Teach' }));
    expect(response.headers.get('retry-after')).toBe('9');
    expect(await response.json()).toEqual({ error: { code: 'QUOTA', message: 'Later' } });
  });
});

describe('raw bytes', () => {
  const PART = '/v1/materials/m1/parts/3';
  const LIMIT = operations.putMaterialPart.maxBodyBytes;
  const put = vi.fn(async ({ body, params }: RuntimeRequestContext<'putMaterialPart'>) =>
    json<'putMaterialPart'>(200, {
      number: Number(params.number),
      bytes: body.byteLength,
      sha256: body.toString('hex', 0, 4),
    }),
  );

  it('reach the handler of a PUT as they were sent, up to the limit', async () => {
    const base = await serve({ putMaterialPart: put });
    // Neither text nor JSON, whatever the request says it is.
    const bytes = new Uint8Array(LIMIT).fill(0xff);
    bytes[1] = 0;
    const headers = { 'content-type': 'application/json' };
    const response = await send(base, PART, { method: 'PUT', body: bytes, headers });
    expect(await response.json()).toEqual({ number: 3, bytes: LIMIT, sha256: 'ff00ffff' });
    expect(await declare(base, 'PUT', PART, LIMIT + 1)).toBe(413);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await send(base, PART, { method: 'POST' })).headers.get('allow')).toBe('PUT');
  });

  it('are not what a PUT with a schema takes: it is checked as any JSON body', async () => {
    const put = vi.fn(async ({ body }: RuntimeRequestContext<'putCourseProgress'>) =>
      json<'putCourseProgress'>(200, { position: { ...body, updatedAt: 1 } }),
    );
    const base = await serve({ putCourseProgress: put });
    const save = (body: string) => send(base, '/v1/courses/c1/progress', { method: 'PUT', body });
    expect((await save('{')).status).toBe(400);
    expect((await save('{"sceneId":"p1","actionIndex":-1}')).status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(await (await save('{"sceneId":"p1","actionIndex":3}')).json()).toEqual({
      position: { sceneId: 'p1', actionIndex: 3, updatedAt: 1 },
    });
  });

  it('are answered whole, with the headers of the handler', async () => {
    const bytes = new Uint8Array([0, 255, 13, 10]);
    const base = await serve({
      getMaterialContent: async () => ({
        kind: 'bytes',
        bytes,
        headers: new Headers({ 'content-type': 'image/png', 'cache-control': 'private, no-store' }),
      }),
    });
    const response = await send(base, '/v1/materials/m1/content');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });
});

describe('a stream request', () => {
  it('writes each frame as an event, with an id only where a client can resume', async () => {
    const base = await serve({
      streamGenerationEvents: async () => ({
        kind: 'stream',
        frames: (async function* (): AsyncGenerator<Item> {
          yield event(4, 'two\nlines');
          yield { frame: { type: 'caught_up', from: 3, seq: 4 } };
        })(),
      }),
    });
    const response = await send(base, `${RUN}/events`);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(await response.text()).toBe(
      `id: 4\nevent: research_sources\ndata: ${JSON.stringify(event(4, 'two\nlines').frame)}\n\n` +
        'event: caught_up\ndata: {"type":"caught_up","from":3,"seq":4}\n\n',
    );
  });

  it.each([
    ['nothing', '', {}, 0],
    ['afterSeq', '?afterSeq=7', {}, 7],
    ['Last-Event-ID', '', { 'last-event-id': '9' }, 9],
    ['both', '?afterSeq=7', { 'last-event-id': '9' }, 9],
  ])('starts after the cursor of %s', async (_, query, headers, expected) => {
    let afterSeq = -1;
    const base = await serve({
      streamGenerationEvents: async (context) => {
        afterSeq = context.afterSeq;
        return { kind: 'stream', frames: (async function* () {})() };
      },
    });
    await (await send(base, `${RUN}/events${query}`, { headers })).text();
    expect(afterSeq).toBe(expected);
  });

  /** A stream that goes on until its signal aborts, and what became of it. */
  function endless(text = '') {
    const state = { taken: 0, ended: false };
    const handlers: HandlerTable = {
      streamGenerationEvents: async ({ signal }) => ({
        kind: 'stream',
        frames: (async function* () {
          try {
            while (!signal.aborted) {
              state.taken += 1;
              yield event(state.taken, text);
              await new Promise((resolve) => setImmediate(resolve));
            }
          } finally {
            state.ended = true;
          }
        })(),
      }),
    };
    return { state, handlers };
  }

  it('takes no frame a slow client has no room for, and lets go when it leaves', async () => {
    const { state, handlers } = endless('x'.repeat(64 * 1024));
    const base = await serve(handlers);
    const leave = new AbortController();
    const response = await send(base, `${RUN}/events`, { signal: leave.signal });
    // Unread: once the buffers between the two are full, no more frames are taken.
    let last = -1;
    await vi.waitFor(
      () => {
        const settled = state.taken === last && last > 0;
        last = state.taken;
        expect(settled).toBe(true);
      },
      { timeout: 10_000, interval: 200 },
    );
    expect(state).toMatchObject({ ended: false });
    leave.abort();
    await expect(response.text()).rejects.toThrow();
    await vi.waitFor(() => expect(state.ended).toBe(true), UNTIL);
  });

  it('sends a long backlog in any script to a client that starts to read late', async () => {
    // A frame fills the response in bytes but not the socket in characters, the case
    // in which Node may not drain. Together they are more than the system buffers.
    const text = '潮'.repeat(getDefaultHighWaterMark(false) / 2);
    const last = 200;
    const base = await serve({
      streamGenerationEvents: async () => ({
        kind: 'stream',
        frames: (async function* () {
          for (let seq = 1; seq <= last; seq++) yield event(seq, text);
        })(),
      }),
    });
    const response = await send(base, `${RUN}/events`);
    // Long enough to fill those buffers, so the rest needs `drain`.
    await new Promise((resolve) => setTimeout(resolve, 300));
    let read = 0;
    for await (const frame of readFrames<GenerationStreamFrame>(response)) {
      if ('seq' in frame) read = frame.seq;
    }
    expect(read).toBe(last);
  });

  it('ends the open streams at once when the listener closes', async () => {
    const { state, handlers } = endless();
    const base = await serve(handlers);
    const response = await send(base, `${RUN}/events`);
    const read = (async () => {
      const frames: GenerationStreamFrame[] = [];
      for await (const frame of readFrames<GenerationStreamFrame>(response)) frames.push(frame);
      return frames;
    })();
    await vi.waitFor(() => expect(state.taken).toBeGreaterThan(2), UNTIL);
    const began = performance.now();
    await listener!.close();
    expect(performance.now() - began).toBeLessThan(900);
    expect(state.ended).toBe(true);
    // A clean end, not a cut connection.
    expect((await read).length).toBeGreaterThan(2);
  });

  it('does not wait for the reader of a stream that stopped reading', async () => {
    const { state, handlers } = endless('x'.repeat(64 * 1024));
    const base = await serve(handlers);
    const req = httpRequest(`${base}${RUN}/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    req.on('error', () => undefined).end();
    const [res] = (await once(req, 'response')) as [IncomingMessage];
    res.on('error', () => undefined).pause();
    // Until the runtime waits for the reader.
    let taken = -1;
    await vi.waitFor(
      () => {
        const before = taken;
        taken = state.taken;
        expect(taken).toBe(before);
      },
      { ...UNTIL, interval: 200 },
    );
    const began = performance.now();
    await listener!.close();
    expect(performance.now() - began).toBeLessThan(900);
    req.destroy();
  });

  it('ends a stream that was still being opened when the listener closed', async () => {
    const { handlers } = endless();
    const opening = Promise.withResolvers<void>();
    const streamGenerationEvents = vi.fn(async (context) => {
      await opening.promise;
      return handlers.streamGenerationEvents!(context);
    }) as unknown as NonNullable<HandlerTable['streamGenerationEvents']>;
    const base = await serve({ streamGenerationEvents });
    const response = send(base, `${RUN}/events`);
    await vi.waitFor(() => expect(streamGenerationEvents).toHaveBeenCalledOnce(), UNTIL);
    const closed = listener!.close();
    opening.resolve();
    const began = performance.now();
    await (await response).text();
    await closed;
    expect(performance.now() - began).toBeLessThan(900);
  });

  it('lets an open request finish when the listener closes, and keeps no connection', async () => {
    const answer = Promise.withResolvers<void>();
    const startGeneration = vi.fn(async () => {
      await answer.promise;
      return refuse(409, 'CONFLICT', 'Answered');
    });
    const base = await serve({ startGeneration });
    const sent = post(base, JSON.stringify({ requirement: 'Teach' }));
    await vi.waitFor(() => expect(startGeneration).toHaveBeenCalledOnce(), UNTIL);
    const closed = listener!.close();
    answer.resolve();
    const began = performance.now();
    expect((await sent).status).toBe(409);
    await closed;
    expect(performance.now() - began).toBeLessThan(900);
  });

  it('cuts a request that does not finish in time, without an answer', async () => {
    const startGeneration = vi.fn(() => new Promise<never>(() => {}));
    const base = await serve({ startGeneration });
    const sent = post(base, JSON.stringify({ requirement: 'Teach' })).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(startGeneration).toHaveBeenCalledOnce(), UNTIL);
    await listener!.close(50);
    // What `fetch` throws for a lost connection: the caller sends it again.
    expect(await sent).toBeInstanceOf(TypeError);
  });

  it('keeps an idle stream alive with comments', async () => {
    const written: string[] = [];
    const res = {
      writeHead: () => res,
      flushHeaders: () => undefined,
      write: (chunk: string) => written.push(chunk) > 0,
      end: () => res,
    } as unknown as ServerResponse;
    const stop = new AbortController();
    const idle = (async function* (): AsyncGenerator<Item> {
      yield event(1);
      await new Promise((resolve) => stop.signal.addEventListener('abort', resolve));
    })();
    const sent = sendSse(res, idle, stop.signal, 5);
    await vi.waitFor(() => expect(written.length).toBeGreaterThan(2), UNTIL);
    stop.abort();
    await sent;
    expect(new Set(written.slice(1))).toEqual(new Set([': ping\n\n']));
    const { length } = written;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(written).toHaveLength(length);
  });

  it('follows a backlog with a comment, long before the next heartbeat', async () => {
    const written: (string | Uint8Array)[] = [];
    const res = {
      writeHead: () => res,
      flushHeaders: () => undefined,
      write: (chunk: string | Uint8Array) => written.push(chunk) > 0,
      end: () => res,
    } as unknown as ServerResponse;
    const stop = new AbortController();
    const backlog = (async function* (): AsyncGenerator<Item> {
      yield event(1);
      yield { frame: { type: 'caught_up', from: 0, seq: 1 } };
      await new Promise((resolve) => stop.signal.addEventListener('abort', resolve));
    })();
    const sent = sendSse(res, backlog, stop.signal);
    await vi.waitFor(() => expect(written).toHaveLength(3), UNTIL);
    // Bytes: `drain` is not reliable after strings (see `encodeSse`).
    expect(written[1]).toBeInstanceOf(Uint8Array);
    expect(String(written[1])).toContain('caught_up');
    expect(written[2]).toBe(': ping\n\n');
    stop.abort();
    await sent;
  });
});

describe('readFrames', () => {
  it('reads frames however the bytes are split, and skips comments', async () => {
    const bytes = new TextEncoder().encode(
      ': ping\n\nid: 1\nevent: progress\ndata: {"type":"progress","text":"植物"}\n\n' +
        ': ping\n\nevent: caught_up\ndata: {"type":"caught_up"}\n\n',
    );
    for (const size of [1, 7, bytes.length]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < bytes.length; at += size) {
            controller.enqueue(bytes.slice(at, at + size));
          }
          controller.close();
        },
      });
      const frames: unknown[] = [];
      for await (const frame of readFrames(new Response(body))) frames.push(frame);
      expect(frames).toEqual([{ type: 'progress', text: '植物' }, { type: 'caught_up' }]);
    }
  });

  it('closes the stream when its reader stops', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode('data: {"a":1}\n\n')),
      cancel,
    });
    for await (const frame of readFrames(new Response(body))) {
      expect(frame).toEqual({ a: 1 });
      break;
    }
    expect(cancel).toHaveBeenCalled();
  });
});

describe('project study transport', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const key = '00000000-0000-4000-8000-000000000002';

  it.each(['guidedProject', 'rolePlay'])(
    'reads a %s snapshot without a workspace',
    async (kind) => {
      const snapshot = {
        seq: 2,
        view: {
          id,
          revision: 2,
          title: 'Practice',
          actions: ['chat'],
          busy: false,
          reportAvailable: false,
          state: {
            status: 'learning',
            position: { milestoneIndex: 0, stageIndex: 0, milestoneId: null },
          },
          stage: { kind },
          role: kind === 'rolePlay' ? 'customer' : 'mentor',
          messages: [],
          decisions: [],
          questions: [],
        },
      };
      expect(Value.Check(operations.getPblStudy.response.schema, snapshot)).toBe(true);
      const baseUrl = await serve({ getPblStudy: async () => json<'getPblStudy'>(200, snapshot) });
      const client = createRuntimeClient({ baseUrl, token: TOKEN });
      expect(await client.getPblStudy({ id })).toEqual(snapshot);
    },
  );

  it('round-trips a revisioned action, the initial board and a typed refusal', async () => {
    const baseUrl = await serve({
      evaluatePblStudy: async ({ params, body, idempotencyKey }) =>
        json<'evaluatePblStudy'>(202, {
          idempotencyKey,
          duplicate: false,
          seq: body.revision + 1,
          resource: { type: 'pbl_study', id: params.id! },
        }),
      getPblBoard: async ({ query }) =>
        json<'getPblBoard'>(200, {
          whiteboard: null,
          lastSeq: query.seq === -1 ? null : query.seq,
        }),
      savePblStudy: async () => ({
        kind: 'error',
        status: 409,
        error: {
          code: 'SANDBOX_CONFLICT',
          message: 'File changed.',
          reason: 'WORKSPACE_FILE_CONFLICT',
        },
      }),
    });
    const client = createRuntimeClient({ baseUrl, token: TOKEN });
    await expect(
      client.evaluatePblStudy({ id, idempotencyKey: key, body: { revision: 4 } }),
    ).resolves.toEqual({
      idempotencyKey: key,
      duplicate: false,
      seq: 5,
      resource: { type: 'pbl_study', id },
    });
    await expect(client.getPblBoard({ id, boardSession: 'initial', seq: -1 })).resolves.toEqual({
      whiteboard: null,
      lastSeq: null,
    });
    await expect(
      client.getPblBoard({ id, boardSession: 'initial', seq: -2 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.savePblStudy({
        id,
        idempotencyKey: id,
        body: { revision: 5, path: 'main.py', text: '', expectedHash: 'a'.repeat(64) },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'SANDBOX_CONFLICT',
      reason: 'WORKSPACE_FILE_CONFLICT',
    });
  });

  it('never dispatches a command with a missing key or a mismatched payload', async () => {
    const handler = vi.fn(async () => refuse(409, 'INTERNAL_ERROR', 'Unexpected invocation'));
    const baseUrl = await serve({
      evaluatePblStudy: handler,
      openPblStudy: handler,
      createPblSample: handler,
    });
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(baseUrl + '/v1/pbl-studies' + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + TOKEN,
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      });
    expect((await post('/' + id + '/evaluate', { revision: 3 })).status).toBe(400);
    expect(
      (
        await post(
          '/' + id + '/evaluate',
          { revision: 3, type: 'next' },
          { 'idempotency-key': key },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await post(
          '',
          { courseId: 'c', sceneId: 's', ownerId: 'other' },
          { 'idempotency-key': key },
        )
      ).status,
    ).toBe(400);
    const sample = { id: 'pbl-' + id, project: { id: 'sample', version: '1' } };
    expect(Value.Check(operations.createPblSample.body, sample)).toBe(true);
    const hash = 'a'.repeat(64);
    for (const binding of [
      { assetId: 'asset' },
      { assetId: 'asset', checksum: hash },
      { packageId: hash },
    ]) {
      const body = { ...sample, project: { ...sample.project, ...binding } };
      expect((await post('/samples', body, { 'idempotency-key': key })).status).toBe(400);
    }
    expect(handler).not.toHaveBeenCalled();
  });
});
