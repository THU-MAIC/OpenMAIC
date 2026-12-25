import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getVoiceRegistrationAdapter } from '@/lib/audio/voice-registration';
import { VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import { pcmS16leMonoToWav } from '@/lib/audio/pcm-wav';
import { generateTTS } from '@/lib/audio/tts-providers';

const transport = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('undici', async (original) => ({
  ...(await original<typeof import('undici')>()),
  fetch: transport,
}));

const adapter = getVoiceRegistrationAdapter('elevenlabs-tts')!;
const account = {
  apiKey: 'example-personal-key',
  baseUrl: 'https://gateway.example/speech/v1/?region=eu',
  publicOnly: true,
};
const sample = Buffer.from(pcmS16leMonoToWav(new Uint8Array(24_000 * 2), 24_000));
const reference = { voiceId: '讲师', referenceAudioBase64: sample.toString('base64') };
const base = 'https://gateway.example/speech';
const personalClone = { voice_id: 'myVoice', category: 'cloned', is_owner: true, name: 'Tutor' };

describe('ElevenLabs account voice adapter', () => {
  beforeEach(() => {
    transport.mockReset();
  });

  it('shares concurrent personal IVC enrollment, posts the WAV as multipart files, and returns the vendor ID', async () => {
    transport.mockResolvedValueOnce(
      Response.json({ voice_id: 'created', requires_verification: false }),
    );
    expect(adapter.supportsRegistration()).toBe(true);
    expect(adapter.supportsBootstrapReferenceClip).toBe(false);
    await expect(
      Promise.all([
        adapter.registerVoice(account, reference),
        adapter.registerVoice(account, reference),
      ]),
    ).resolves.toEqual(['created', 'created']);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe(base + '/v1/voices/add?region=eu');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('xi-api-key')).toBe(account.apiKey);
    const form = init?.body as FormData;
    expect(form.get('name')).toBe('讲师');
    const files = form.getAll('files') as File[];
    expect(files).toHaveLength(1);
    expect(files[0].type).toBe('audio/wav');
    expect(Buffer.from(await files[0].arrayBuffer())).toEqual(sample);
  });

  it('returns a distinct pending-verification result for the created ID and rejects invalid provider responses', async () => {
    transport.mockResolvedValueOnce(
      Response.json({ voice_id: 'awaiting', requires_verification: true }),
    );
    const result = adapter.registerVoice(account, reference);
    await expect(result).rejects.toBeInstanceOf(VoiceVerificationRequiredError);
    await expect(result).rejects.toMatchObject({ voiceId: 'awaiting' });
    transport.mockResolvedValueOnce(Response.json({ voice_id: '' }));
    await expect(adapter.registerVoice(account, reference)).rejects.toThrow(/Invalid ElevenLabs/);
  });

  it('fetches every page, merges duplicate IDs, omits pending voices and lists non-owned voices as read-only', async () => {
    transport
      .mockResolvedValueOnce(
        Response.json({
          voices: [
            personalClone,
            {
              voice_id: 'pending',
              voice_verification: { requires_verification: true, is_verified: false },
            },
            { voice_id: 'stock', category: 'premade' },
          ],
          has_more: true,
          next_page_token: 'page/2+next',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          voices: [
            personalClone,
            { voice_id: 'designed', category: 'generated', is_owner: true },
            { voice_id: 'shared', category: 'cloned', is_owner: false },
          ],
          has_more: false,
          next_page_token: null,
        }),
      );
    await expect(adapter.listVoices!(account)).resolves.toEqual([
      { id: 'myVoice', name: 'Tutor', kind: 'clone', canDeleteRemote: true },
      { id: 'stock', name: 'stock', kind: 'system', canDeleteRemote: false },
      { id: 'designed', name: 'designed', kind: 'designed', canDeleteRemote: false },
      { id: 'shared', name: 'shared', kind: 'clone', canDeleteRemote: false },
    ]);
    const requests = transport.mock.calls.map(([u]) => new URL(String(u)));
    expect(requests.map((u) => u.pathname)).toEqual(['/speech/v2/voices', '/speech/v2/voices']);
    expect(requests[1].searchParams.get('next_page_token')).toBe('page/2+next');
    expect(requests[0].searchParams.get('next_page_token')).toBeNull();
    expect(requests[0].searchParams.get('voice_type')).toBe('saved');
    expect(requests[1].searchParams.get('region')).toBe('eu');
  });

  it('fails an inconsistent pagination response without reporting a partial list as complete', async () => {
    for (let i = 0; i < 2; i++)
      transport.mockResolvedValueOnce(
        Response.json({ voices: [], has_more: true, next_page_token: 'same' }),
      );
    await expect(adapter.listVoices!(account)).rejects.toThrow(/pagination/);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('checks ownership in the filtered account list when the v1 detail omits ownership', async () => {
    transport.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === 'DELETE') return Response.json({ status: 'ok' });
      if (url.pathname === '/speech/v1/voices/myVoice') {
        return Response.json({ ...personalClone, is_owner: null });
      }
      expect(url.pathname).toBe('/speech/v2/voices');
      expect(url.searchParams.getAll('voice_ids')).toEqual(['myVoice']);
      expect(url.searchParams.get('voice_type')).toBe('saved');
      expect(url.searchParams.get('region')).toBe('eu');
      return Response.json({ voices: [personalClone], has_more: false });
    });

    await adapter.deleteVoice!(account, 'myVoice', undefined, 'clone');

    expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'DELETE']);
    expect(String(transport.mock.calls[1][0])).toBe(base + '/v1/voices/myVoice?region=eu');
  });

  it.each([
    { voices: [], has_more: false },
    { voices: [{ ...personalClone, is_owner: false }], has_more: false },
    { voices: [{ ...personalClone, is_owner: null }], has_more: false },
    { voices: [{ ...personalClone, category: 'professional' }], has_more: false },
    { voices: [{ ...personalClone, category: 'generated' }], has_more: false },
    { voices: [{ ...personalClone, category: 'premade' }], has_more: false },
    { voices: [{ ...personalClone, voice_id: 'different' }], has_more: false },
    { voices: [personalClone, personalClone], has_more: false },
    { voices: [personalClone], has_more: true, next_page_token: 'next' },
  ])('refuses deletion without one unambiguous owned clone in the result (%j)', async (page) => {
    transport.mockResolvedValueOnce(Response.json(page));
    await expect(adapter.deleteVoice!(account, 'myVoice', undefined, 'clone')).rejects.toThrow(
      /owned/,
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.method).toBe('GET');
  });

  it('validates the audio, personal key, and endpoint policy before sending a request', async () => {
    await expect(
      adapter.registerVoice(account, { ...reference, referenceAudioBase64: 'invalid' }),
    ).rejects.toThrow(/PCM WAV/);
    const shared = { ...account, managed: true };
    await expect(adapter.voiceExists(shared, 'myVoice')).resolves.toBe('unknown');
    await expect(adapter.listVoices!(shared)).rejects.toThrow(/personal/);
    await expect(adapter.deleteVoice!(shared, 'myVoice', undefined, 'clone')).rejects.toThrow(
      /personal/,
    );
    await expect(adapter.deleteVoice!(account, 'myVoice', undefined, 'designed')).rejects.toThrow(
      /clone/,
    );
    await expect(adapter.listVoices!({ ...account, apiKey: '' })).rejects.toThrow(/key/);
    await expect(
      adapter.listVoices!({ ...account, baseUrl: 'http://127.0.0.1/v1' }),
    ).rejects.toThrow(/Local\/private/);
    expect(transport).not.toHaveBeenCalled();
  });

  it('trims voice ids and accepts null for whatever ElevenLabs leaves out', async () => {
    transport.mockResolvedValueOnce(
      Response.json({
        voices: [
          {
            voice_id: ' v1 ',
            name: null,
            category: null,
            is_owner: null,
            voice_verification: null,
            labels: { accent: 'x' },
          },
        ],
        has_more: false,
        total_count: 1,
      }),
    );
    await expect(adapter.listVoices!(account)).resolves.toEqual([
      { id: 'v1', name: 'v1', kind: 'system', canDeleteRemote: false },
    ]);
    transport.mockResolvedValueOnce(
      Response.json({ voice_id: ' new ', requires_verification: false }),
    );
    await expect(adapter.registerVoice(account, reference)).resolves.toBe('new');
  });

  it.each<[string, unknown]>([
    ['a blank voice id', { voices: [{ voice_id: ' ' }], has_more: false }],
    ['no voice id', { voices: [{ name: 'x' }], has_more: false }],
    ['a name that is not text', { voices: [{ voice_id: 'a', name: 1 }], has_more: false }],
    ['an owner flag in words', { voices: [{ voice_id: 'a', is_owner: 'true' }], has_more: false }],
    [
      'half a verification',
      {
        voices: [{ voice_id: 'a', voice_verification: { requires_verification: true } }],
        has_more: false,
      },
    ],
    ['no list', { has_more: false }],
    ['no end marker', { voices: [] }],
    ['a numeric cursor', { voices: [], has_more: true, next_page_token: 1 }],
    ['a list as the answer', []],
  ])('refuses a voice list with %s', async (_name, body) => {
    transport.mockResolvedValueOnce(Response.json(body));
    await expect(adapter.listVoices!(account)).rejects.toThrow(
      'Invalid ElevenLabs voice response.',
    );
  });

  it('refuses a deletion ElevenLabs does not confirm with "ok"', async () => {
    transport
      .mockResolvedValueOnce(Response.json({ voices: [personalClone], has_more: false }))
      .mockResolvedValueOnce(Response.json({ status: 'pending' }));
    await expect(adapter.deleteVoice!(account, 'myVoice', undefined, 'clone')).rejects.toThrow(
      'Invalid ElevenLabs voice response.',
    );
  });

  it('reports a failed provider operation without exposing its response body', async () => {
    transport.mockResolvedValueOnce(new Response('private account details', { status: 401 }));
    await expect(adapter.registerVoice(account, reference)).rejects.toThrow(
      'ElevenLabs voice request failed (HTTP 401).',
    );
  });

  it('treats only ElevenLabs’ explicit voice_not_found as a recoverable synthesis failure', async () => {
    const speech = () =>
      generateTTS({ providerId: 'elevenlabs-tts', apiKey: 'test', voice: 'old-voice' }, 'Hello');
    transport.mockResolvedValueOnce(
      Response.json({ detail: { type: 'not_found', code: 'voice_not_found' } }, { status: 404 }),
    );
    await expect(speech()).rejects.toMatchObject({ code: 'TTS_VOICE_UNAVAILABLE' });
    transport.mockResolvedValueOnce(
      Response.json({ detail: { status: 'voice_not_found' } }, { status: 400 }),
    );
    await expect(speech()).rejects.toMatchObject({ code: 'TTS_VOICE_UNAVAILABLE' });
    transport.mockResolvedValueOnce(
      Response.json(
        { detail: { code: 'invalid_api_key', status: 'voice_not_found' } },
        { status: 401 },
      ),
    );
    await expect(speech()).rejects.toThrow(/invalid_api_key/);
    transport.mockResolvedValueOnce(new Response('proxy reports voice_not_found', { status: 404 }));
    await expect(speech()).rejects.toThrow(/ElevenLabs TTS API error: proxy reports/);
  });
});
