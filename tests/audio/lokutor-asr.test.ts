import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { transcribeAudio } from '@/lib/audio/asr-providers';
import { ASR_PROVIDERS } from '@/lib/audio/constants';

const mockFetch = vi.hoisted(() => vi.fn() as Mock);
// The provider adapters issue requests through undici's fetch (with a pinned
// dispatcher), not the Next-patched global, so the double lives here.
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: mockFetch };
});

/** A 16 kHz mono 16-bit PCM WAV of `seconds` of silence, as media extraction produces. */
function pcmWav(seconds: number): Buffer {
  const rate = 16000;
  const dataBytes = Math.round(seconds * rate) * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function okResponse(text: string) {
  return new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Lokutor ASR', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('posts the OpenAI multipart transcription request with its defaults', async () => {
    mockFetch.mockResolvedValueOnce(okResponse('Hola a todos'));

    const result = await transcribeAudio(
      { providerId: 'lokutor-asr', apiKey: 'lk-key', language: 'es' },
      pcmWav(1),
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.lokutor.com/v1/audio/transcriptions');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer lk-key');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('response_format')).toBe('json');
    expect(form.get('language')).toBe('es');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.wav');
    expect(file.type).toBe('audio/wav');
    expect(result).toEqual({ text: 'Hola a todos' });
  });

  it('sends a browser recording as it is and no language for auto-detect', async () => {
    mockFetch.mockResolvedValueOnce(okResponse('Good morning'));

    await transcribeAudio(
      { providerId: 'lokutor-asr', apiKey: 'lk-key', language: 'auto' },
      new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' }),
    );

    const form = mockFetch.mock.calls[0][1].body as FormData;
    expect(form.has('language')).toBe(false);
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.webm');
    expect(file.type).toBe('audio/webm');
  });

  it('keeps a configured base URL', async () => {
    mockFetch.mockResolvedValueOnce(okResponse('ok'));

    await transcribeAudio(
      { providerId: 'lokutor-asr', apiKey: 'lk-key', baseUrl: 'https://proxy.example.com/v1/' },
      pcmWav(1),
    );

    expect(mockFetch.mock.calls[0][0]).toBe('https://proxy.example.com/v1/audio/transcriptions');
  });

  it('names Lokutor and the status in errors', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('{"code":"auth.invalid_key","message":"Invalid API key"}', { status: 401 }),
    );

    await expect(
      transcribeAudio({ providerId: 'lokutor-asr', apiKey: 'bad' }, pcmWav(1)),
    ).rejects.toThrow(/^Lokutor ASR API error \(401\): .*Invalid API key/);
  });

  it('requires an API key', async () => {
    await expect(transcribeAudio({ providerId: 'lokutor-asr' }, pcmWav(1))).rejects.toThrow(
      'API key required for ASR provider: lokutor-asr',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('Lokutor ASR provider metadata', () => {
  const provider = ASR_PROVIDERS['lokutor-asr'];

  it('advertises the request path the shared OpenAI-compatible request posts to', () => {
    expect(provider.defaultBaseUrl).toBe('https://api.lokutor.com/v1');
    expect(provider.endpointPath).toBe('/audio/transcriptions');
  });

  it('accepts browser recordings without a WAV transcode', () => {
    expect(provider.supportedFormats).toContain('webm');
  });

  it('offers auto-detect and its languages, without Chinese, Japanese or Korean', () => {
    expect(provider.supportedLanguages[0]).toBe('auto');
    expect(provider.supportedLanguages).toEqual(
      expect.arrayContaining(['en', 'es', 'ca', 'gl', 'eu', 'pt', 'fr', 'it', 'de', 'nl', 'pl']),
    );
    expect(provider.supportedLanguages).toEqual(expect.arrayContaining(['ro', 'ru']));
    for (const code of ['zh', 'yue', 'ja', 'ko']) {
      expect(provider.supportedLanguages).not.toContain(code);
    }
  });

  it('keeps default media chunks under the 25 MB request limit', async () => {
    const { mediaASRChunkSec } = await import('@/lib/document/extractors/local-media');
    // Media chunks are 16 kHz mono s16le WAV: 32,000 bytes a second.
    expect(mediaASRChunkSec('lokutor-asr') * 32_000 + 44).toBeLessThan(25 * 1000 * 1000);
  });
});
