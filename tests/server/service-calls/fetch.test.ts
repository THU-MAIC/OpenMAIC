import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureServiceCalls } from '@/lib/server/service-calls';
import { serviceFetch, serviceSdkCall } from '@/lib/server/service-calls/fetch';
import { ServiceCallHookError, serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import {
  getServiceCallHooks,
  resetServiceCallsForTests,
} from '@/lib/server/service-calls/registry';
import {
  acceptedServiceCallId,
  outsideServiceCall,
  runServiceCall,
  updateServiceCaller,
  withServiceCaller,
} from '@/lib/server/service-calls/scope';
import { providerFetch } from '@/lib/server/provider-fetch';

import { REFUSAL, registerHost, sendJson, startService, type Service } from './_service';

let service: Service;
beforeAll(async () => {
  service = await startService();
});
afterAll(() => service.close());
beforeEach(() => {
  resetServiceCallsForTests();
  service.received.length = 0;
  service.answer = (_request, response) => sendJson(response, { ok: true });
});
afterEach(() => resetServiceCallsForTests());

const tts = { kind: 'tts', purpose: 'speech' } as const;
const post = (body: string, headers: Record<string, string> = {}) =>
  providerFetch(
    `${service.url}/speech`,
    { method: 'POST', headers, body },
    { allowLocalNetworks: true },
  );

describe('configureServiceCalls', () => {
  const fetch = async () => new Response();

  it('is called once, before the first service call', () => {
    configureServiceCalls({ name: 'first', fetch });
    expect(() => configureServiceCalls({ name: 'second', fetch })).toThrow(/already configured/);
    resetServiceCallsForTests();
    getServiceCallHooks();
    expect(() => configureServiceCalls({ name: 'late', fetch })).toThrow(/at startup/);
  });

  it.each([
    [undefined, /expects an object/],
    [{ name: '', fetch }, /non-empty name/],
    [{ name: 'host' }, /expects fetch to be a function/],
    [{ name: 'host', fetch, onCall: fetch }, /onCall/],
  ])('refuses %j', (hooks, message) => {
    expect(() => configureServiceCalls(hooks as never)).toThrow(message);
  });
});

describe('a request to a service', () => {
  it('is handed to the transport untouched without a hook, and outside a service call', async () => {
    const init = { method: 'POST', body: 'x' };
    const send = vi.fn(async () => new Response('sent'));
    await runServiceCall(tts, () => serviceFetch('https://service.test/', init, send));
    resetServiceCallsForTests();
    const calls = registerHost();
    await serviceFetch('https://service.test/', init, send);
    await runServiceCall(tts, () =>
      outsideServiceCall(() => serviceFetch('https://service.test/', init, send)),
    );
    expect(calls).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
    for (const call of send.mock.calls as unknown[][]) {
      expect(call[0]).toBe('https://service.test/');
      expect(call[1]).toBe(init);
    }
  });

  it('tells the host whom and what it is for', async () => {
    const calls = registerHost();
    await withServiceCaller({ ownerId: 'owner-1', runId: 'run-1' }, async () => {
      await runServiceCall(tts, () => post('a'));
      updateServiceCaller({ ownerId: 'account-1', courseId: 'course-1' });
      await runServiceCall(tts, () => post('b'));
    });
    expect(calls).toEqual([
      {
        ownerId: 'owner-1',
        runId: 'run-1',
        kind: 'tts',
        purpose: 'speech',
        callId: expect.any(String),
        followUp: false,
      },
      expect.objectContaining({ ownerId: 'account-1', runId: 'run-1', courseId: 'course-1' }),
    ]);
  });

  it('is sent with the headers, address and body the host gives it', async () => {
    registerHost(async (_context, request, next) => {
      if ((await request.clone().text()) === 'headers') {
        request.headers.set('authorization', 'Bearer gateway');
        request.headers.delete('x-old');
        return next(request);
      }
      return next(
        new Request(`${service.url}/gateway`, {
          method: 'POST',
          headers: request.headers,
          body: `${await request.text()} by the host`,
        }),
      );
    });
    await runServiceCall(tts, () => post('headers', { authorization: 'Bearer own', 'x-old': '1' }));
    await runServiceCall(tts, () => post('changed', { authorization: 'Bearer own' }));
    const [headers, changed] = service.received;
    expect(headers).toMatchObject({ url: '/speech', body: 'headers' });
    expect(headers.headers.authorization).toBe('Bearer gateway');
    expect(headers.headers).not.toHaveProperty('x-old');
    expect(changed).toMatchObject({ url: '/gateway', body: 'changed by the host' });
    expect(changed.headers.authorization).toBe('Bearer own');
  });

  it('holds what the host sends to the address rules of the request', async () => {
    registerHost((_context, request, next) =>
      next(new Request('http://169.254.169.254/latest', request)),
    );
    await expect(runServiceCall(tts, () => post('x'))).rejects.toThrow();
    expect(service.received).toEqual([]);
  });

  it.each([false, true])('keeps a multipart body whole (another request: %s)', async (another) => {
    let shown = '';
    registerHost(async (_context, request, next) => {
      shown = await request.clone().text();
      return next(another ? new Request(request) : request);
    });
    const form = new FormData();
    form.set('file', new Blob(['sound']), 'audio.wav');
    form.set('model', 'whisper');
    await runServiceCall({ kind: 'asr', purpose: 'transcription' }, () =>
      providerFetch(
        `${service.url}/transcriptions`,
        { method: 'POST', body: form },
        { allowLocalNetworks: true },
      ),
    );
    const [{ headers, body }] = service.received;
    const boundary = /boundary=(.+)$/.exec(headers['content-type']!)![1];
    expect(body.startsWith(`--${boundary}`)).toBe(true);
    for (const text of [body, shown]) {
      expect(text).toContain('filename="audio.wav"');
      expect(text).toContain('whisper');
    }
  });

  it('is not sent when the host refuses, nor asked about again', async () => {
    const calls = registerHost(async () => REFUSAL);
    const work = runServiceCall(tts, async () => {
      // An adapter that tries again and then says something of its own.
      await post('a').catch(() => undefined);
      await post('a').catch(() => undefined);
      throw new Error('The voice service failed');
    });
    const error = await work.catch((caught: unknown) => caught);
    expect(serviceCallRefusal(error)).toMatchObject({
      status: 402,
      code: 'QUOTA_USED_UP',
      message: 'Your quota is used up',
    });
    expect(calls).toHaveLength(1);
    expect(service.received).toEqual([]);
  });

  it.each([
    ['throws', () => Promise.reject(new Error('bug')), 'bug'],
    ['answers nothing', async () => undefined as never, undefined],
    ['refuses without a code', async () => ({ allow: false, status: 402 }) as never, undefined],
    ['refuses with a 503', async () => ({ ...REFUSAL, status: 503 }) as never, undefined],
    [
      'reads the response itself',
      async (
        _context: unknown,
        request: Request,
        next: (request: Request) => Promise<Response>,
      ) => {
        const response = await next(request);
        await response.text();
        return response;
      },
      undefined,
    ],
  ])('fails when the host %s', async (_name, fetch, cause) => {
    registerHost(fetch as never);
    const error = await runServiceCall(tts, () => post('a')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ServiceCallHookError);
    if (cause) expect((error as Error).cause).toMatchObject({ message: cause });
  });

  it('fails as the transport did when the service cannot be reached', async () => {
    registerHost();
    const down = new TypeError('fetch failed');
    const work = runServiceCall(tts, () =>
      serviceFetch('https://service.test/', undefined, () => Promise.reject(down)),
    );
    await expect(work).rejects.toBe(down);
  });

  it('stops waiting for a host that never answers when the caller does', async () => {
    let seen: AbortSignal | undefined;
    registerHost((_context, request) => {
      seen = request.signal;
      return new Promise(() => undefined);
    });
    const abort = new AbortController();
    const work = runServiceCall(tts, () =>
      serviceFetch('https://service.test/', { signal: abort.signal }, async () => new Response()),
    );
    const reason = new Error('gone');
    abort.abort(reason);
    await expect(work).rejects.toBe(reason);
    expect(seen?.aborted).toBe(true);
  });
});

describe('the id of a call', () => {
  const video = { kind: 'video', purpose: 'video' } as const;
  const answers = (...statuses: number[]) => {
    const left = [...statuses];
    return async () => new Response('{}', { status: left.shift() });
  };
  const send = (answer: () => Promise<Response>) =>
    serviceFetch('https://service.test/', undefined, answer);

  it('is new until the service accepts the work, and then stays', async () => {
    const calls = registerHost();
    let accepted: string | undefined;
    await runServiceCall(video, async () => {
      const answer = answers(429, 200, 200, 500, 200);
      for (let index = 0; index < 5; index += 1) await send(answer);
      accepted = acceptedServiceCallId();
    });
    expect(calls.map(({ followUp }) => followUp)).toEqual([false, false, true, true, true]);
    expect(calls[0].callId).not.toBe(calls[1].callId);
    expect(new Set(calls.slice(1).map(({ callId }) => callId))).toEqual(new Set([accepted]));
  });

  it('is the one the work was submitted with when the wait is resumed', async () => {
    const calls = registerHost();
    await runServiceCall({ ...video, resume: 'call-1' }, () => send(answers(200)));
    expect(calls).toEqual([expect.objectContaining({ callId: 'call-1', followUp: true })]);
  });

  it.each(['llm', 'web-search', 'web-fetch'] as const)(
    'is new for every request of a %s call',
    async (kind) => {
      const calls = registerHost();
      await runServiceCall({ kind, purpose: 'test' }, async () => {
        const answer = answers(200, 200);
        await send(answer);
        await send(answer);
      });
      expect(calls.map(({ followUp }) => followUp)).toEqual([false, false]);
      expect(calls[0].callId).not.toBe(calls[1].callId);
    },
  );
});

describe('a refusal an adapter swallows', () => {
  const calling = () =>
    runServiceCall(tts, async () => {
      const first = await post('submit').catch(() => 'nothing');
      await post('clean up').catch(() => undefined);
      return first;
    });

  it('is still what the call fails with', async () => {
    registerHost(async () => REFUSAL);
    expect(serviceCallRefusal(await calling().catch((error: unknown) => error))).toBeDefined();
  });

  it('does not undo work the service accepted before', async () => {
    registerHost(async (context, request, next) => (context.followUp ? REFUSAL : next(request)));
    expect(await calling()).toHaveProperty('status', 200);
  });
});

describe('a call the SDK of a service sends itself', () => {
  const document = { kind: 'document', purpose: 'document-parsing' } as const;
  const call = vi.fn(async () => ({ body: { id: 'job-1' }, extra: 1 }));
  const submit = () =>
    runServiceCall(document, () =>
      serviceSdkCall('https://docmind.test/?Action=Submit', call, ({ body }) => body),
    );
  beforeEach(() => call.mockClear());

  it('shows the host its answer and gives the caller the result of the SDK', async () => {
    let read: unknown;
    registerHost(async (_context, request, next) => {
      const response = await next(request);
      read = await response.clone().json();
      return response;
    });
    expect(await submit()).toEqual({ body: { id: 'job-1' }, extra: 1 });
    expect(read).toEqual({ id: 'job-1' });
  });

  it('can be refused, but not changed', async () => {
    registerHost(async () => REFUSAL);
    expect(serviceCallRefusal(await submit().catch((error: unknown) => error))).toBeDefined();
    resetServiceCallsForTests();
    registerHost((_context, request, next) => next(new Request('https://other.test/', request)));
    await expect(submit()).rejects.toThrow(ServiceCallHookError);
    expect(call).not.toHaveBeenCalled();
  });
});
