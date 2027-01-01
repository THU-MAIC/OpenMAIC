import { beforeEach, describe, expect, it, vi } from 'vitest';

import { asrRequestUrl, transcribeAudio } from '@/lib/audio/asr-providers';

const transport = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('undici', async (original) => ({
  ...(await original<typeof import('undici')>()),
  fetch: transport,
}));

describe('Azure STT adapter', () => {
  beforeEach(() => {
    transport.mockReset();
  });

  it('normalizes regional endpoints and preserves explicit paths or api-version', () => {
    expect(asrRequestUrl('azure-asr', 'https://eastus.api.cognitive.microsoft.com/')).toBe(
      'https://eastus.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15',
    );
    expect(asrRequestUrl('azure-asr', 'https://westeurope.stt.speech.microsoft.com')).toBe(
      'https://westeurope.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15',
    );
    expect(
      asrRequestUrl(
        'azure-asr',
        'https://eastus.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2024-11-15',
      ),
    ).toBe(
      'https://eastus.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2024-11-15',
    );
    expect(asrRequestUrl('azure-asr', 'https://{region}.api.cognitive.microsoft.com')).toBe(
      'https://{region}.api.cognitive.microsoft.com',
    );
    expect(asrRequestUrl('openai-whisper', 'https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1',
    );
    expect(asrRequestUrl('azure-asr', 'not a url')).toBe('not a url');
  });

  it('rejects placeholder region base URLs before sending a network request', async () => {
    await expect(
      transcribeAudio(
        {
          providerId: 'azure-asr',
          apiKey: 'azure-key',
          baseUrl: 'https://{region}.api.cognitive.microsoft.com',
        },
        Buffer.from('audio'),
      ),
    ).rejects.toThrow(/real region/);
    expect(transport).not.toHaveBeenCalled();
  });

  it('maps language codes to locales, omits auto, and extracts combinedPhrases or phrases', async () => {
    transport.mockResolvedValueOnce(
      Response.json({
        combinedPhrases: [{ text: 'Hello' }, { text: '' }, { text: 'world' }],
        phrases: [{ text: 'fallback' }],
      }),
    );

    const first = await transcribeAudio(
      {
        providerId: 'azure-asr',
        apiKey: 'sub-key',
        baseUrl: 'https://eastus.stt.speech.microsoft.com/',
        language: 'zh',
        publicOnly: true,
      },
      Buffer.from([1, 2, 3]),
    );

    expect(first).toEqual({ text: 'Hello world' });
    const [url1, init1] = transport.mock.calls[0];
    expect(String(url1)).toBe(
      'https://eastus.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15',
    );
    expect(init1?.method).toBe('POST');
    expect(new Headers(init1?.headers).get('Ocp-Apim-Subscription-Key')).toBe('sub-key');
    const form1 = init1?.body as FormData;
    expect(form1.get('definition')).toBe(JSON.stringify({ locales: ['zh-CN'] }));
    expect(form1.get('audio')).toBeInstanceOf(File);

    transport.mockResolvedValueOnce(
      Response.json({
        phrases: [{ text: 'Fallback' }, { text: 'phrase' }],
      }),
    );
    const second = await transcribeAudio(
      {
        providerId: 'azure-asr',
        apiKey: 'sub-key',
        baseUrl: 'https://eastus.api.cognitive.microsoft.com',
        language: 'auto',
        publicOnly: true,
      },
      new Blob(['bytes'], { type: 'audio/webm' }),
    );

    expect(second).toEqual({ text: 'Fallback phrase' });
    const form2 = transport.mock.calls[1][1]?.body as FormData;
    expect(form2.get('definition')).toBeNull();

    transport.mockResolvedValueOnce(Response.json({}));
    const third = await transcribeAudio(
      {
        providerId: 'azure-asr',
        apiKey: 'sub-key',
        baseUrl: 'https://eastus.api.cognitive.microsoft.com',
        language: 'en-GB',
        publicOnly: true,
      },
      Buffer.from('a'),
    );
    expect(third).toEqual({ text: '' });
    const form3 = transport.mock.calls[2][1]?.body as FormData;
    expect(form3.get('definition')).toBe(JSON.stringify({ locales: ['en-GB'] }));
  });

  it('throws a descriptive error with HTTP status when Azure returns an error response', async () => {
    transport.mockResolvedValueOnce(new Response('Invalid subscription key', { status: 401 }));

    await expect(
      transcribeAudio(
        {
          providerId: 'azure-asr',
          apiKey: 'bad-key',
          baseUrl: 'https://eastus.api.cognitive.microsoft.com',
          publicOnly: true,
        },
        Buffer.from('audio'),
      ),
    ).rejects.toThrow('Azure STT error (401): Invalid subscription key');
  });
});
