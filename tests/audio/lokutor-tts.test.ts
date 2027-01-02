import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { generateTTS, TTSRateLimitError } from '@/lib/audio/tts-providers';
import { DEFAULT_TTS_MODELS, DEFAULT_TTS_VOICES, TTS_PROVIDERS } from '@/lib/audio/constants';

const mockFetch = vi.hoisted(() => vi.fn() as Mock);
// The provider adapters issue requests through undici's fetch (with a pinned
// dispatcher), not the Next-patched global, so the double lives here.
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: mockFetch };
});

/** An MPEG audio frame header followed by a few payload bytes. */
function mp3Response() {
  return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0xc4, 1, 2, 3, 4]), {
    status: 200,
    headers: { 'Content-Type': 'audio/mpeg' },
  });
}

describe('Lokutor TTS', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('posts the OpenAI /audio/speech request to the Lokutor endpoint with its defaults', async () => {
    mockFetch.mockResolvedValueOnce(mp3Response());

    const result = await generateTTS(
      { providerId: 'lokutor-tts', apiKey: 'lk-key', voice: 'F1' },
      'Hello, class.',
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.lokutor.com/v1/audio/speech');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer lk-key');
    expect(JSON.parse(init.body)).toEqual({
      model: 'tts-1',
      input: 'Hello, class.',
      voice: 'F1',
      speed: 1.0,
      response_format: 'mp3',
    });
    expect(result.format).toBe('mp3');
    expect(result.audio.byteLength).toBe(8);
  });

  it('keeps a configured base URL, model and speed', async () => {
    mockFetch.mockResolvedValueOnce(mp3Response());

    await generateTTS(
      {
        providerId: 'lokutor-tts',
        apiKey: 'lk-key',
        baseUrl: 'https://proxy.example.com/v1',
        modelId: 'tts-1',
        voice: 'M2',
        speed: 1.5,
      },
      'Hola.',
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://proxy.example.com/v1/audio/speech');
    expect(JSON.parse(init.body)).toMatchObject({ model: 'tts-1', voice: 'M2', speed: 1.5 });
  });

  it('names Lokutor in errors and reads a top-level error message', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ code: 'auth.invalid_key', message: 'Invalid API key' }, { status: 401 }),
    );

    await expect(
      generateTTS({ providerId: 'lokutor-tts', apiKey: 'bad', voice: 'F1' }, 'Hello'),
    ).rejects.toThrow('Lokutor TTS API error: Invalid API key');
  });

  it('maps HTTP 429 to a rate-limit error for Lokutor', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ message: 'Too many requests' }, { status: 429 }),
    );

    const failure = await generateTTS(
      { providerId: 'lokutor-tts', apiKey: 'lk-key', voice: 'F1' },
      'Hello',
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TTSRateLimitError);
    expect((failure as TTSRateLimitError).provider).toBe('Lokutor');
  });

  it('requires an API key', async () => {
    await expect(generateTTS({ providerId: 'lokutor-tts', voice: 'F1' }, 'Hello')).rejects.toThrow(
      'API key required for TTS provider: lokutor-tts',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('OpenAI and custom TTS keep their defaults in the shared request', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('still defaults openai-tts to the OpenAI endpoint and model', async () => {
    mockFetch.mockResolvedValueOnce(mp3Response());

    await generateTTS({ providerId: 'openai-tts', apiKey: 'sk', voice: 'alloy' }, 'Hello');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(init.body).model).toBe('gpt-4o-mini-tts');
  });

  it('still defaults a custom provider to the OpenAI model and names OpenAI in errors', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ error: { message: 'bad voice' } }, { status: 400 }),
    );

    await expect(
      generateTTS(
        {
          providerId: 'custom-tts-mine',
          apiKey: 'sk',
          baseUrl: 'https://tts.example.com/v1',
          voice: 'x',
        },
        'Hello',
      ),
    ).rejects.toThrow('OpenAI TTS API error: bad voice');
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://tts.example.com/v1/audio/speech');
    expect(JSON.parse(init.body).model).toBe('gpt-4o-mini-tts');
  });
});

describe('Lokutor TTS provider metadata', () => {
  const provider = TTS_PROVIDERS['lokutor-tts'];

  it('advertises the request path the shared OpenAI request posts to', () => {
    expect(provider.defaultBaseUrl).toBe('https://api.lokutor.com/v1');
    expect(provider.endpointPath).toBe('/audio/speech');
  });

  it('lists the ten voices with their genders and a default that exists', () => {
    expect(provider.voices.map((voice) => voice.id)).toEqual([
      'F1',
      'F2',
      'F3',
      'F4',
      'F5',
      'M1',
      'M2',
      'M3',
      'M4',
      'M5',
    ]);
    for (const voice of provider.voices) {
      expect(voice.gender).toBe(voice.id.startsWith('F') ? 'female' : 'male');
    }
    expect(provider.voices.map((voice) => voice.id)).toContain(DEFAULT_TTS_VOICES['lokutor-tts']);
    expect(DEFAULT_TTS_MODELS['lokutor-tts']).toBe(provider.defaultModelId);
  });

  it('does not claim Chinese, Japanese or Korean for any voice', () => {
    for (const voice of provider.voices) {
      const languages = voice.language.split(', ');
      expect(languages).toContain('en');
      expect(languages).not.toContain('zh');
      expect(languages).not.toContain('ja');
      expect(languages).not.toContain('ko');
    }
  });
});
