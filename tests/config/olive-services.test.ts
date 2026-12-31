/**
 * The services the Olive plan brings, against a scripted service on this
 * machine: what each adapter sends and what it makes of the answers.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateTTS } from '@/lib/audio/tts-providers';
import { generateWithOliveVideo } from '@/lib/media/adapters/olive-video-adapter';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import { parseWithOliveDocument } from '@/lib/pdf/olive-document';
import { MaterialSourceRefusedError } from '@/lib/server/material-extraction/errors';
import { olive } from '@/lib/web-fetch/providers/olive';
import { searchWithOlive } from '@/lib/web-search/olive';

interface Seen {
  method: string;
  path: string;
  authorization?: string;
  type?: string;
  body: Buffer;
}
type Answer = { status?: number; type?: string; body: unknown };

const seen: Seen[] = [];
let answers: Answer[] = [];
let server: Server;
let origin: string;

async function read(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** A second of silence, long enough to pass for audio. */
function wav(): Buffer {
  const data = Buffer.alloc(16_000 * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16_000, 24);
  head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

beforeEach(async () => {
  seen.length = 0;
  answers = [];
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
  server = createServer(async (req, res) => {
    const { authorization, 'content-type': type } = req.headers;
    const body = await read(req);
    seen.push({ method: req.method!, path: req.url!, authorization, type, body });
    const answer = answers.shift() ?? { status: 500, body: {} };
    const raw = Buffer.isBuffer(answer.body);
    res.writeHead(answer.status ?? 200, { 'content-type': answer.type ?? 'application/json' });
    res.end(raw ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  vi.unstubAllEnvs();
});

const base = () => `${origin}/v1`;
const json = (index: number) => JSON.parse(seen[index].body.toString()) as Record<string, unknown>;

describe('Olive speech', () => {
  const speak = () =>
    generateTTS(
      {
        providerId: 'olive-tts',
        modelId: 'olive-tts',
        voice: 'lively',
        apiKey: 'token',
        baseUrl: base(),
      },
      'Welcome to the café',
    );

  it('takes the audio from the answer', async () => {
    answers = [{ type: 'audio/wav', body: wav() }];
    const { format, audio } = await speak();
    expect(format).toBe('wav');
    expect(audio.length).toBeGreaterThan(1000);
    expect(seen[0]).toMatchObject({ path: '/v1/audio/speech', authorization: 'Bearer token' });
    expect(json(0)).toEqual({
      model: 'olive-tts',
      input: 'Welcome to the café',
      voice: 'lively',
      response_format: 'mp3',
    });
  });

  it('follows a link to the audio without sending the credential along', async () => {
    answers = [
      { body: { audioUrl: `${origin}/files/clip.wav`, format: 'wav' } },
      { type: 'audio/wav', body: wav() },
    ];
    expect((await speak()).format).toBe('wav');
    expect(seen[1]).toMatchObject({ path: '/files/clip.wav', authorization: undefined });
  });

  it('keeps what the service says about a refusal', async () => {
    const error = { message: 'no credits', type: 'insufficient_quota', code: 'weekly_quota' };
    answers = [{ status: 403, body: { error } }];
    await expect(speak()).rejects.toMatchObject({ cause: { data: { error } } });
  });
});

describe('Olive video', () => {
  it.each(VIDEO_PROVIDERS['olive-video'].videoCapabilities!.aspectRatios!)(
    'asks for %s as an exact size with a 720 short side',
    async (aspectRatio) => {
      answers = [{ status: 402, body: {} }];
      await expect(
        generateWithOliveVideo(
          { providerId: 'olive-video', apiKey: 'token', baseUrl: base(), model: 'olive-video' },
          { prompt: 'a paper city', aspectRatio, duration: 4 },
        ),
      ).rejects.toThrow('402');
      const { size, ...rest } = json(0);
      expect(rest).toEqual({ model: 'olive-video', prompt: 'a paper city', seconds: '4' });
      const [width, height] = String(size).split('x').map(Number);
      const [w, h] = aspectRatio.split(':').map(Number);
      expect(Math.min(width, height)).toBe(720);
      expect(width * h).toBe(height * w);
    },
  );

  it('polls the task and returns the link to the clip, or why there is none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const generate = async (last: Record<string, unknown>) => {
      answers = [
        { body: { id: 'task-1', status: 'queued' } },
        { body: { status: 'in_progress' } },
        { body: last },
      ];
      const result = generateWithOliveVideo(
        { providerId: 'olive-video', apiKey: 'token', baseUrl: base(), model: 'olive-video' },
        { prompt: 'a paper city' },
      ).catch((error: Error) => error);
      let settled = false;
      void result.then(() => (settled = true));
      while (!settled) {
        await vi.advanceTimersByTimeAsync(10_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      return result;
    };
    try {
      expect(await generate({ status: 'completed', url: 'https://cdn.example.com/a.mp4' })).toEqual(
        {
          url: 'https://cdn.example.com/a.mp4',
          duration: 5,
          width: 1280,
          height: 720,
        },
      );
      expect(seen[2]).toMatchObject({ method: 'GET', path: '/v1/videos/task-1' });
      const failed = await generate({ status: 'failed', error: { code: 'content_rejected' } });
      expect(String(failed)).toContain('content_rejected');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Olive documents', () => {
  const parse = () =>
    parseWithOliveDocument(
      { providerId: 'olive-document', apiKey: 'token', baseUrl: base() },
      Buffer.from('%PDF-1.7'),
      { fileName: 'Résumé.pdf', mimeType: 'application/pdf' },
    );

  it('uploads the file and reads its result', async () => {
    answers = [
      {
        body: {
          results: { Résumé: { md_content: '# Naïve Bayes', content_list: '[]', images: {} } },
        },
      },
    ];
    const parsed = await parse();
    expect(parsed.text).toContain('Naïve Bayes');
    expect(parsed.metadata?.parser).toBe('olive-document');
    expect(seen[0]).toMatchObject({ path: '/v1/pdf/parse', authorization: 'Bearer token' });
    const sent = seen[0].body.toString();
    expect(sent).toContain('name="files"; filename="Résumé.pdf"');
    expect(sent).toContain('olive-document');
  });

  it('says a document has too many pages, and names any other refusal by its code', async () => {
    answers = [{ status: 400, body: { error: { code: 'pdf_too_many_pages' } } }];
    await expect(parse()).rejects.toBeInstanceOf(MaterialSourceRefusedError);
    answers = [{ status: 400, body: { error: { code: 'unsupported_file' } } }];
    await expect(parse()).rejects.toThrow('unsupported_file');
  });
});

describe('Olive page reading', () => {
  const read = () =>
    olive.extract('https://example.com/page', {
      credentials: { apiKey: 'token', baseUrl: `${base()}/` },
    });

  it('returns the page as Markdown', async () => {
    answers = [{ body: { title: 'Page', url: 'https://example.com/page', content: '# Page' } }];
    expect(await read()).toEqual({ title: 'Page', markdown: '# Page' });
    expect(seen[0]).toMatchObject({ path: '/v1/tools/fetch', authorization: 'Bearer token' });
    expect(json(0)).toEqual({ url: 'https://example.com/page' });
  });

  it('gives the status of a refusal without guessing its reason', async () => {
    answers = [{ status: 403, body: { error: { type: 'insufficient_quota' } } }];
    await expect(read()).rejects.toThrow('Web fetch provider returned HTTP 403');
    expect(seen).toHaveLength(1);
  });
});

describe('Olive search', () => {
  it('returns the results, the summary before the snippet', async () => {
    answers = [
      {
        body: {
          results: [
            { title: 'One', url: 'https://example.com/1', snippet: 'short', summary: 'longer' },
            { url: 'https://example.com/2', content: 'text' },
            { title: 'No address' },
          ],
        },
      },
    ];
    const { sources } = await searchWithOlive({
      query: 'Schrödinger equation',
      apiKey: 'token',
      baseUrl: base(),
    });
    expect(sources.map(({ title, url, content }) => [title, url, content])).toEqual([
      ['One', 'https://example.com/1', 'longer'],
      ['https://example.com/2', 'https://example.com/2', 'text'],
    ]);
    expect(seen[0]).toMatchObject({ path: '/v1/tools/search', authorization: 'Bearer token' });
    expect(json(0)).toEqual({ query: 'Schrödinger equation' });
  });
});
