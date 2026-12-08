import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { searchWeb } from '@/lib/web-search';

type Reply = (request: IncomingMessage, response: ServerResponse) => void;
const canary = 'not-a-real-key-quoted-"-and-backslash-\\';
const row = (url = 'https://example.com/source') => ({
  title: 'Source',
  url,
  description: 'A search description',
  highlights: { code: 'SUCCESS', highlights: ['A relevant passage.', 'Another passage.'] },
});

describe('Context.dev native search dispatch', () => {
  let server: Server;
  let baseUrl: string;
  let reply: Reply;
  let requests: Array<{ path: string; authorization?: string; body: Record<string, unknown> }>;
  const search = (options: Partial<Parameters<typeof searchWeb>[0]> = {}) =>
    searchWeb({
      providerId: 'contextdev' as Parameters<typeof searchWeb>[0]['providerId'],
      query: '  source evidence  ',
      apiKey: canary,
      baseUrl,
      ...options,
    });

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      requests.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: JSON.parse(body),
      });
      reply(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  beforeEach(() => {
    requests = [];
    reply = (_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ results: [row(), row('https://example.com/second')] }));
    };
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it('uses the real HTTP transport, keyed native contract and Highlights by default', async () => {
    const result = await search();
    expect(requests).toEqual([
      {
        path: '/v1/web/search',
        authorization: `Bearer ${canary}`,
        body: {
          query: 'source evidence',
          numResults: 5,
          highlightsOptions: { enabled: true, maxCharacters: 1500 },
        },
      },
    ]);
    expect(result).toMatchObject({
      query: 'source evidence',
      answer: '',
      sources: [
        {
          title: 'Source',
          url: 'https://example.com/source',
          content: 'A relevant passage.\n\nAnother passage.',
        },
        {},
      ],
    });
    expect(result.responseTime).toBeGreaterThanOrEqual(0);
  });

  it('normalizes the host query/count contract and accepts base or full endpoint URLs', async () => {
    await search({ query: `  ${'q'.repeat(600)}  `, maxResults: 999 });
    await search({ maxResults: 0, baseUrl: `${baseUrl}/web/search` });
    await search({ maxResults: 2.9, baseUrl: `${baseUrl}/` });
    await search({ maxResults: Number.NaN });
    expect(requests.map((request) => request.path)).toEqual(Array(4).fill('/v1/web/search'));
    expect(requests[0].body.query).toHaveLength(400);
    expect(requests.map((request) => request.body.numResults)).toEqual([100, 1, 2, 5]);
  });

  it('does not issue a request for missing credentials or an empty query', async () => {
    await expect(search({ apiKey: '' })).rejects.toThrow('API key');
    await expect(search({ query: ' \n\t ' })).rejects.toThrow('query');
    expect(requests).toHaveLength(0);
  });

  it('returns an honestly empty result for a valid empty search', async () => {
    reply = (_request, response) => response.end(JSON.stringify({ results: [] }));
    expect((await search()).sources).toEqual([]);
  });

  it('uses only successful nonblank Highlights and labels description fallback', async () => {
    reply = (_request, response) =>
      response.end(
        JSON.stringify({
          results: [
            { ...row(), highlights: { code: 'TIMEOUT', highlights: ['untrusted failed passage'] } },
            {
              ...row('https://example.com/empty'),
              highlights: { code: 'SUCCESS', highlights: [' ', null, 9] },
            },
            { ...row('https://example.com/null'), highlights: null },
            {
              ...row('https://example.com/no-description'),
              description: null,
              highlights: { code: 'ERROR', highlights: null },
            },
          ],
        }),
      );
    const result = await search();
    expect(result.sources.map((source) => source.content)).toEqual([
      'Description: A search description',
      'Description: A search description',
      'Description: A search description',
      '',
    ]);
  });

  it('omits malformed rows and unsafe citations while preserving safe source identity', async () => {
    reply = (_request, response) =>
      response.end(
        JSON.stringify({
          results: [
            null,
            42,
            {},
            row('javascript:alert(1)'),
            row('https://user:password@example.com'),
            row('https://example.com\\@elsewhere.example'),
            row('https://exa\u0000mple.com'),
            { ...row(), title: null },
          ],
        }),
      );
    expect((await search()).sources).toEqual([
      expect.objectContaining({
        title: 'https://example.com/source',
        url: 'https://example.com/source',
      }),
    ]);
  });

  it.each([401, 402, 403, 429, 500])(
    'reports HTTP %s without provider error payloads or causes',
    async (status) => {
      reply = (_request, response) => {
        response.statusCode = status;
        response.end(
          JSON.stringify({ message: canary, error_data: { apiKey: canary }, request_id: canary }),
        );
      };
      const error = await search().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(`HTTP ${status}`);
      expect(String(error)).not.toContain(canary);
      expect(error).not.toHaveProperty('cause');
    },
  );

  it.each(['not JSON', '{}', '{"results":null}', '{"results":{}}'])(
    'rejects a malformed response without reflecting it: %s',
    async (body) => {
      reply = (_request, response) => response.end(body);
      await expect(search()).rejects.toThrow('Invalid Context.dev search response');
    },
  );

  it('rejects an oversized streamed body instead of inventing success', async () => {
    reply = (_request, response) =>
      response.end(JSON.stringify({ results: [], padding: 'x'.repeat(2 * 1024 * 1024) }));
    await expect(search()).rejects.toThrow('response');
  });

  it('bounds excerpt size and does not expose response metadata', async () => {
    reply = (_request, response) =>
      response.end(
        JSON.stringify({
          results: [{ ...row(), highlights: { code: 'SUCCESS', highlights: ['x'.repeat(5000)] } }],
          request_id: canary,
        }),
      );
    const result = await search({ maxResults: 1 });
    expect(result.sources[0].content.length).toBeLessThanOrEqual(1500);
    expect(result.sources).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it('preserves caller cancellation through the native dispatcher', async () => {
    reply = () => {};
    const controller = new AbortController();
    const pending = search({ signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('handles a transport failure without retaining an arbitrary cause', async () => {
    reply = (request) => request.socket.destroy();
    const error = await search().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('cause');
    expect(String(error)).not.toContain(canary);
  });

  it('refuses credential-bearing endpoint URLs before the transport logs them', async () => {
    await expect(search({ baseUrl: 'https://secret@example.com/v1' })).rejects.toThrow('base URL');
    expect(requests).toHaveLength(0);
  });
});
