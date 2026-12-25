/** Model calls through the real SDK and transports, against a service on a real socket. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { callLLM, streamLLM } from '@/lib/ai/llm';
import { attachModelFallback } from '@/lib/ai/model-fallbacks';
import { runFailureCode } from '@/lib/server/generation/run/failure-code';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { languageModelFor } from '@/lib/server/model-config/llm';
import type { ServiceCallContext } from '@/lib/server/service-calls';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import { resetServiceCallsForTests } from '@/lib/server/service-calls/registry';

import { REFUSAL, registerHost, sendJson, startService, type Service } from './_service';

let service: Service;
beforeAll(async () => {
  service = await startService();
});
afterAll(() => service.close());
beforeEach(() => {
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
  resetServiceCallsForTests();
  resetGenerationRunHooksForTests();
  service.received.length = 0;
  service.answer = answerText;
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetServiceCallsForTests();
});

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
const chunk = (delta: object, more: object = {}) =>
  `data: ${JSON.stringify({
    id: 'chat-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: null }],
    ...more,
  })}\n\n`;
const ending = `${chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}${chunk(
  {},
  { choices: [], usage },
)}data: [DONE]\n\n`;

/** A whole or a streamed answer, as the request asks. */
const answerText: Service['answer'] = ({ body }, response) => {
  if (!JSON.parse(body).stream) {
    return sendJson(response, {
      id: 'chat-1',
      object: 'chat.completion',
      created: 1,
      model: 'test-model',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' },
      ],
      usage,
    });
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(chunk({ role: 'assistant', content: 'Hello' }));
  response.end(ending);
};

/** A deployment's model, or one of a user's own endpoint. */
async function model(providerSource: 'deployment' | 'workspace' = 'deployment') {
  const { model } = await languageModelFor({
    registryId: 'openrouter',
    presetId: 'openrouter',
    providerId: 'openrouter',
    modelId: 'test-model',
    apiKey: 'test-key',
    baseUrl: `${service.url}/v1`,
    providerSource,
  } as never);
  return model;
}

async function streamed(languageModel: Awaited<ReturnType<typeof model>>, options: object = {}) {
  const result = streamLLM(
    { model: languageModel, prompt: 'Hello', ...options } as never,
    'agent-runtime',
  );
  let text = '';
  for await (const part of result.fullStream) {
    if (part.type === 'error') throw part.error;
    if (part.type === 'text-delta') text += part.text;
  }
  return text;
}

describe('a model call', () => {
  it.each(['deployment', 'workspace'] as const)(
    'passes the hook once for each request of a %s model, with what it is for',
    async (source) => {
      const calls = registerHost();
      const languageModel = await model(source);
      await callLLM({ model: languageModel, prompt: 'Name this' }, 'conversation-title');
      expect(await streamed(languageModel)).toBe('Hello');
      expect(calls).toEqual([
        expect.objectContaining({ kind: 'llm', purpose: 'conversation-title', followUp: false }),
        expect.objectContaining({ kind: 'llm', purpose: 'agent-runtime', followUp: false }),
      ]);
      expect(service.received).toHaveLength(2);
    },
  );

  it('passes it again, with another id, for each retry of the SDK and for the fallback', async () => {
    const calls = registerHost();
    service.answer = (request, response) => {
      if (service.received.length <= 3) {
        response.writeHead(503, { 'retry-after-ms': '1' });
        return void response.end('{}');
      }
      return answerText(request, response);
    };
    const primary = await model();
    const fallback = await model();
    attachModelFallback(primary, async () => ({ model: fallback, modelString: 'fallback' }));
    const { text } = await callLLM({ model: primary, prompt: 'Hello' }, 'quiz-grade');
    expect(text).toBe('Hello');
    expect(service.received).toHaveLength(4);
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map(({ callId }) => callId)).size).toBe(4);
  });

  it.each(['deployment', 'workspace'] as const)(
    'that the host refuses ends without a retry or the fallback (%s)',
    async (source) => {
      const calls = registerHost(async () => REFUSAL);
      const languageModel = await model(source);
      const load = vi.fn();
      attachModelFallback(languageModel, load);
      for (const work of [
        callLLM({ model: languageModel, prompt: 'Hello' }, 'quiz-grade', { retries: 2 }),
        streamed(languageModel),
      ]) {
        const error = await work.catch((caught: unknown) => caught);
        expect(serviceCallRefusal(error)).toBeDefined();
        expect(runFailureCode(error)).toEqual({
          errorCode: 'QUOTA_USED_UP',
          statusCode: 402,
          message: 'Your quota is used up',
        });
      }
      expect(calls).toHaveLength(2);
      expect(service.received).toEqual([]);
    },
  );

  it('can go to another account and endpoint', async () => {
    registerHost((_context, request, next) => {
      const headers = new Headers(request.headers);
      headers.set('authorization', 'Bearer other-account');
      return next(
        new Request(request.url.replace('/v1/', '/other/v1/'), new Request(request, { headers })),
      );
    });
    expect(await streamed(await model())).toBe('Hello');
    expect(service.received[0].url).toBe('/other/v1/chat/completions');
    expect(service.received[0].headers.authorization).toBe('Bearer other-account');
    expect(JSON.parse(service.received[0].body)).toMatchObject({ model: 'test-model' });
  });

  it.each(['deployment', 'workspace'] as const)(
    'can have another body, whole or streamed (%s)',
    async (source) => {
      // A gateway that takes one value of a parameter only.
      registerHost(async (_context, request, next) => {
        const body = (await request.json()) as object;
        return next(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: JSON.stringify({ ...body, reasoning_effort: 'none' }),
            signal: request.signal,
          }),
        );
      });
      const languageModel = await model(source);
      const { text } = await callLLM({ model: languageModel, prompt: 'Hello' }, 'quiz-grade');
      expect(text).toBe('Hello');
      expect(await streamed(languageModel)).toBe('Hello');
      const sent = service.received.map(({ body }) => JSON.parse(body));
      expect(sent).toEqual([
        expect.objectContaining({ model: 'test-model', reasoning_effort: 'none' }),
        expect.objectContaining({ model: 'test-model', reasoning_effort: 'none', stream: true }),
      ]);
      for (const { body, headers } of service.received) {
        expect(headers['content-length']).toBe(String(Buffer.byteLength(body)));
      }
    },
  );
});

describe('the response of a model call', () => {
  /** Register a host that reads a copy of every response, and answer what it read. */
  function reading(read: (response: Response, context: ServiceCallContext) => Promise<unknown>) {
    const found: Promise<unknown>[] = [];
    registerHost(async (context, request, next) => {
      const response = await next(request);
      found.push(read(response.clone(), context).catch((error: unknown) => ({ failed: error })));
      return response;
    });
    return found;
  }

  it('can be read whole: headers, JSON and the last part of a stream', async () => {
    const found = reading(async (copy) => ({
      id: copy.headers.get('x-request-id'),
      body: await copy.text(),
    }));
    const languageModel = await model();
    await callLLM({ model: languageModel, prompt: 'Hello' }, 'quiz-grade');
    await streamed(languageModel);
    const [whole, stream] = (await Promise.all(found)) as { id: string | null; body: string }[];
    expect(whole.id).toBe('req-1');
    expect(JSON.parse(whole.body).usage).toEqual(usage);
    expect(stream.body).toContain(JSON.stringify(usage));
    expect(stream.body.trimEnd().endsWith('[DONE]')).toBe(true);
  });

  it('reaches the caller part by part while the host reads slowly, or fails at it', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const found = reading(async (copy) => {
      await held;
      await copy.text();
      throw new Error('the ledger is down');
    });
    let finish = () => {};
    service.answer = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ role: 'assistant', content: 'Hel' }));
      finish = () => void response.end(chunk({ content: 'lo' }) + ending);
    };
    const { textStream } = streamLLM({ model: await model(), prompt: 'Hello' }, 'agent-runtime');
    const parts = textStream[Symbol.asyncIterator]();
    // The first part arrives while the service still holds the second back.
    expect((await parts.next()).value).toBe('Hel');
    finish();
    expect((await parts.next()).value).toBe('lo');
    expect((await parts.next()).done).toBe(true);
    release();
    expect(await Promise.all(found)).toEqual([{ failed: expect.any(Error) }]);
  });

  it('ends for the host too when the stream breaks', async () => {
    const found = reading((copy) => copy.text());
    service.answer = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ role: 'assistant', content: 'Hel' }), () =>
        setTimeout(() => response.destroy(), 20),
      );
    };
    await streamed(await model()).catch(() => undefined);
    expect(await Promise.all(found)).toEqual([{ failed: expect.anything() }]);
  });

  it('ends for the host too when the caller stops', async () => {
    const found = reading((copy) => copy.text());
    service.answer = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ role: 'assistant', content: 'Hel' }));
    };
    const abort = new AbortController();
    const { textStream } = streamLLM(
      { model: await model(), prompt: 'Hello', abortSignal: abort.signal },
      'agent-runtime',
    );
    const parts = textStream[Symbol.asyncIterator]();
    await parts.next();
    abort.abort();
    expect(await Promise.all(found)).toEqual([{ failed: expect.anything() }]);
  });
});
