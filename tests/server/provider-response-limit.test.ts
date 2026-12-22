/**
 * Decoded-size bounds on provider responses.
 *
 * The provider transport decodes `Content-Encoding` transparently, so a body
 * of a few hundred compressed bytes can decode to gigabytes. These tests
 * drive real loopback servers that answer with highly compressed bodies and
 * check that every reader stops at its ceiling: the shared transport, the
 * model-list probe, the LLM transport (without AI SDK retries) and a video
 * adapter's polling loop.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib';

import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DownloadSizeLimitError, limitResponseBody } from '@/lib/media/bounded-download';
import { pollSeedanceTask } from '@/lib/media/adapters/seedance-adapter';
import { runPolledTask } from '@/lib/media/polled-task';
import {
  DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
  destroyAudioProviderDispatchersForTests,
  providerFetch,
} from '@/lib/server/provider-fetch';
import { clientBaseUrlLlmFetch, toCallerSafeTransportError } from '@/lib/server/llm-provider-fetch';
import { fetchModels, ModelListTooLargeError } from '@/lib/server/model-fetch';
import { MAX_MEDIA_PROVIDER_RESPONSE_BYTES } from '@/lib/server/media-provider-fetch';

const MiB = 1024 * 1024;
// Larger than every ceiling, including the transport default.
const OVERSIZED_DECODED_BYTES = 512 * MiB;

type Encoding = 'br' | 'gzip';

/** Compress `decodedBytes` of `fill` without ever holding them in memory. */
async function compressedRepeat(
  encoding: Encoding,
  decodedBytes: number,
  fill = 0x20,
): Promise<Buffer> {
  const compressor =
    encoding === 'br'
      ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
      : createGzip({ level: 9 });
  const chunks: Buffer[] = [];
  compressor.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    compressor.on('end', resolve);
    compressor.on('error', reject);
  });
  const block = Buffer.alloc(MiB, fill);
  for (let written = 0; written < decodedBytes; written += block.length) {
    if (!compressor.write(block)) {
      await new Promise((resolve) => compressor.once('drain', resolve));
    }
  }
  compressor.end();
  await done;
  return Buffer.concat(chunks);
}

/** A JSON prefix followed by `decodedBytes` of whitespace, compressed. */
async function compressedOversizedJson(encoding: Encoding): Promise<Buffer> {
  // Whitespace keeps the body a valid JSON prefix, so only the size can fail.
  return compressedRepeat(encoding, OVERSIZED_DECODED_BYTES, 0x20);
}

const payloads: Record<Encoding, Buffer> = { br: Buffer.alloc(0), gzip: Buffer.alloc(0) };

const servers: Server[] = [];

interface Loopback {
  origin: string;
  requests: () => number;
}

async function startLoopback(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<Loopback> {
  let count = 0;
  const server = createServer((req, res) => {
    count += 1;
    req.resume();
    req.on('end', () => handler(req, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requests: () => count };
}

function sendOversized(res: ServerResponse, encoding: Encoding, contentType = 'application/json') {
  res.writeHead(200, { 'Content-Type': contentType, 'Content-Encoding': encoding });
  res.end(payloads[encoding]);
}

function rssMiB(): number {
  return process.memoryUsage().rss / MiB;
}

const LOCAL = { allowLocalNetworks: true } as const;
const originalAllowLocal = process.env.ALLOW_LOCAL_NETWORKS;

beforeAll(async () => {
  payloads.br = await compressedOversizedJson('br');
  payloads.gzip = await compressedOversizedJson('gzip');
  // The point of the fixture: a tiny wire body that decodes past every limit.
  expect(payloads.br.length).toBeLessThan(64 * 1024);
  expect(payloads.gzip.length).toBeLessThan(MiB);
}, 120_000);

beforeEach(() => {
  destroyAudioProviderDispatchersForTests();
  process.env.ALLOW_LOCAL_NETWORKS = 'true';
});

afterEach(async () => {
  destroyAudioProviderDispatchersForTests();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

afterAll(() => {
  if (originalAllowLocal === undefined) delete process.env.ALLOW_LOCAL_NETWORKS;
  else process.env.ALLOW_LOCAL_NETWORKS = originalAllowLocal;
});

describe('limitResponseBody', () => {
  function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
  }

  it('passes a body under the ceiling through unchanged', async () => {
    const original = new Response(streamOf('{"ok":', 'true}'), {
      status: 201,
      statusText: 'Created',
      headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
    });

    const limited = limitResponseBody(original, 64);

    expect(limited.status).toBe(201);
    expect(limited.statusText).toBe('Created');
    expect(limited.headers.get('x-request-id')).toBe('r1');
    expect(await limited.json()).toEqual({ ok: true });
  });

  it('errors the body past the ceiling with a size error', async () => {
    const limited = limitResponseBody(new Response(streamOf('a'.repeat(40), 'b'.repeat(40))), 64);

    const error = await limited.text().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DownloadSizeLimitError);
    expect(error).not.toBeInstanceOf(TypeError);
  });

  it('drops the wire length and encoding headers and keeps the URL', async () => {
    const original = new Response(streamOf('hello'), {
      headers: { 'content-encoding': 'br', 'content-length': '3', 'content-type': 'text/plain' },
    });
    Object.defineProperty(original, 'url', { value: 'https://provider.example/v1/models' });

    const limited = limitResponseBody(original, 64);

    expect(limited.headers.get('content-encoding')).toBeNull();
    expect(limited.headers.get('content-length')).toBeNull();
    expect(limited.headers.get('content-type')).toBe('text/plain');
    expect(limited.url).toBe('https://provider.example/v1/models');
    expect(await limited.text()).toBe('hello');
  });

  it('keeps the declared length of an unencoded body', () => {
    const limited = limitResponseBody(
      new Response(streamOf('hello'), { headers: { 'content-length': '5' } }),
      64,
    );

    expect(limited.headers.get('content-length')).toBe('5');
  });

  it('returns a response without a body unchanged', () => {
    const empty = new Response(null, { status: 204 });

    expect(limitResponseBody(empty, 1)).toBe(empty);
  });
});

describe('the shared provider transport', () => {
  it.each(['br', 'gzip'] as const)(
    'stops a %s body at the caller ceiling without buffering it',
    async (encoding) => {
      const server = await startLoopback((_req, res) => sendOversized(res, encoding));
      const before = rssMiB();

      const response = await providerFetch(`${server.origin}/v1/models`, undefined, {
        ...LOCAL,
        rejectRedirects: true,
        maxResponseBytes: 2 * MiB,
      });
      const error = await response.json().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DownloadSizeLimitError);
      expect((error as DownloadSizeLimitError).maxBytes).toBe(2 * MiB);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(rssMiB() - before).toBeLessThan(64);
    },
    30_000,
  );

  it('applies the default ceiling when the caller sets none', async () => {
    const server = await startLoopback((_req, res) => sendOversized(res, 'br'));

    const response = await providerFetch(`${server.origin}/download`, undefined, LOCAL);
    const reader = response.body!.getReader();
    let total = 0;
    const error = await (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return null;
          total += value.byteLength;
        }
      } catch (e) {
        return e;
      }
    })();

    expect(error).toBeInstanceOf(DownloadSizeLimitError);
    expect(total).toBeLessThanOrEqual(DEFAULT_MAX_PROVIDER_RESPONSE_BYTES);
  }, 60_000);

  it('bounds the final response after a followed redirect', async () => {
    const server = await startLoopback((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/final' });
        res.end();
        return;
      }
      sendOversized(res, 'gzip');
    });

    const response = await providerFetch(`${server.origin}/start`, undefined, {
      ...LOCAL,
      maxResponseBytes: MiB,
    });

    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toBeInstanceOf(DownloadSizeLimitError);
  });

  it('answers a status a Response cannot carry as an empty 502', async () => {
    const server = await startLoopback((_req, res) => {
      res.writeHead(999, { 'Content-Encoding': 'br', 'Content-Type': 'application/json' });
      res.end(payloads.br);
    });

    const response = await providerFetch(`${server.origin}/v1/models`, undefined, {
      ...LOCAL,
      rejectRedirects: true,
    });

    expect(response.status).toBe(502);
    expect(response.ok).toBe(false);
    expect(await response.text()).toBe('');
  });

  it('keeps a 204 answer empty', async () => {
    const server = await startLoopback((_req, res) => {
      res.writeHead(204);
      res.end();
    });

    const response = await providerFetch(
      `${server.origin}/v1/voices/1`,
      { method: 'DELETE' },
      LOCAL,
    );

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  it('leaves the caller signal alone when the ceiling is hit', async () => {
    const server = await startLoopback((_req, res) => sendOversized(res, 'br'));
    const controller = new AbortController();

    const response = await providerFetch(
      `${server.origin}/v1/models`,
      { signal: controller.signal },
      { ...LOCAL, rejectRedirects: true, maxResponseBytes: MiB },
    );
    await expect(response.text()).rejects.toBeInstanceOf(DownloadSizeLimitError);

    expect(controller.signal.aborted).toBe(false);
  });
});

describe('model list probe', () => {
  it.each(['br', 'gzip'] as const)(
    'refuses an oversized %s model list without a retry',
    async (encoding) => {
      const server = await startLoopback((_req, res) => sendOversized(res, encoding));
      const before = rssMiB();

      const error = await fetchModels(`${server.origin}/v1`, 'key').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ModelListTooLargeError);
      expect((error as Error).message).toBe('The model list response is too large');
      expect(server.requests()).toBe(1);
      expect(rssMiB() - before).toBeLessThan(96);
    },
    30_000,
  );

  it('accepts a large catalog well under the ceiling', async () => {
    const data = Array.from({ length: 12_000 }, (_, i) => ({
      id: `vendor-${i}/model-${i}-instruct`,
      owned_by: 'vendor',
      description: 'x'.repeat(320),
    }));
    const body = JSON.stringify({ data });
    expect(body.length).toBeGreaterThan(4 * MiB);
    const compressed = await new Promise<Buffer>((resolve, reject) => {
      const gzip = createGzip();
      const chunks: Buffer[] = [];
      gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
      gzip.on('end', () => resolve(Buffer.concat(chunks)));
      gzip.on('error', reject);
      gzip.end(body);
    });
    const server = await startLoopback((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(compressed);
    });

    const models = await fetchModels(`${server.origin}/v1`, 'key');

    expect(models).toHaveLength(12_000);
  });
});

describe('LLM transport for a caller-chosen endpoint', () => {
  it('fails an oversized JSON completion once, without AI SDK retries', async () => {
    const server = await startLoopback((_req, res) => sendOversized(res, 'br'));
    const openai = createOpenAI({
      baseURL: `${server.origin}/v1`,
      apiKey: 'key',
      fetch: clientBaseUrlLlmFetch,
    });

    const error = await generateText({ model: openai.chat('test-model'), prompt: 'hi' }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect(server.requests()).toBe(1);
  }, 30_000);
});

describe('toCallerSafeTransportError', () => {
  it('keeps a size refusal as is, so it is not retried as a connection failure', () => {
    const refusal = new DownloadSizeLimitError('response', MiB, 'Provider response');

    expect(toCallerSafeTransportError(refusal)).toBe(refusal);
  });
});

describe('video adapter polling', () => {
  it('stops polling at the first oversized status answer', async () => {
    const server = await startLoopback((_req, res) => sendOversized(res, 'gzip'));
    const config = {
      providerId: 'seedance',
      apiKey: 'key',
      baseUrl: `${server.origin}/api/v3`,
      fetchImpl: (input: string | URL, init?: RequestInit) =>
        providerFetch(input, init, {
          ...LOCAL,
          rejectRedirects: true,
          maxResponseBytes: MAX_MEDIA_PROVIDER_RESPONSE_BYTES,
        }),
    } as Parameters<typeof pollSeedanceTask>[0];

    const error = await runPolledTask({
      submit: async () => ({ status: 'submitted', taskId: 'task-1' }),
      poll: async (taskId) => {
        const result = await pollSeedanceTask(config, taskId);
        return result ? { status: 'done', result } : { status: 'pending' };
      },
      intervalMs: 1,
      maxAttempts: 60,
      label: 'Seedance video generation',
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DownloadSizeLimitError);
    expect(server.requests()).toBe(1);
  }, 30_000);
});
