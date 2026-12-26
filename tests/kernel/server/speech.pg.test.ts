/**
 * Speech, transcription and voices over the Runtime's HTTP entry on PostgreSQL:
 * whose service a call goes to, what is refused before it goes there, that it
 * ends with its caller, and what is kept of it. The speech service is a fake
 * behind the transport; everything else is real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { claimOwner } from '@/lib/persistence/owner-claims';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';
import { encodePrincipal } from '@/runtime/contract/generated/sdk';

import { bootKernel, SERVICE_KEY, servicePrincipal, type Kernel } from './_kernel';

type Service = (url: URL, init: RequestInit & { headers: Headers }) => Promise<Response>;
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), usage: vi.fn(async () => {}) }));
vi.mock('undici', async (original) => ({
  ...(await original<typeof import('undici')>()),
  fetch: mocks.fetch,
}));
vi.mock('@/lib/server/usage-storage', async (original) => ({
  ...(await original<typeof import('@/lib/server/usage-storage')>()),
  recordGenerationUsage: mocks.usage,
}));

const TEXT = 'The mitochondrion is the powerhouse of the cell';
const RECORDING = Buffer.from('a recording of what a learner said');
const recorded = {
  audio: RECORDING.toString('base64'),
  mimeType: 'audio/webm',
  fileName: 'question.webm',
};
/** The start of an MP3 file, enough for the check of what a service answers. */
const MP3 = Buffer.concat([Buffer.from('ID3\x04\0\0\0\0\0\0', 'latin1'), Buffer.alloc(256)]);
const SHARED_KEY = 'key-of-the-deployment';

let serial = 0;
const owner = () => `user-${(serial += 1)}`;
const visitor = () => `anon:${crypto.randomUUID()}`;
const keyOf = (ownerId: string) => `key-of-${ownerId}`;

/** A provider of a workspace may not have the id of one of the deployment. */
const config = (apiKey: string, prefix = ''): ModelConfigFile => ({
  providers: {
    [`${prefix}speech`]: {
      preset: 'elevenlabs-tts',
      apiKey,
      models: ['eleven_multilingual_v2'],
    },
    [`${prefix}listening`]: { preset: 'openai-whisper', apiKey, models: ['whisper-1'] },
  },
  slots: {
    tts: `${prefix}speech:eleven_multilingual_v2`,
    asr: `${prefix}listening:whisper-1`,
  },
});

/** A WAV recording of so many seconds of silence. */
function wav(seconds: number): Buffer {
  const bytes = Buffer.alloc(44 + 48_000 * seconds);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24);
  bytes.writeUInt32LE(48_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('speech over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_speech_test');
  });
  afterAll(async () => {
    setDeploymentConfigForTests();
    setWorkspaceLayerLoaderForTests();
    await kernel?.close();
  });

  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.usage.mockClear();
    service(async (url) =>
      url.pathname.endsWith('/audio/transcriptions')
        ? Response.json({ text: 'What is a cell?' })
        : new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } }),
    );
    setDeploymentConfigForTests({
      layer: { source: 'deployment', config: config(SHARED_KEY, 'shared-') },
      legacy: false,
      notices: [],
    });
    setWorkspaceLayerLoaderForTests(async (ownerId) => ({
      source: 'workspace',
      config: config(keyOf(ownerId)),
      revision: 3,
    }));
  });

  function service(answer: Service) {
    mocks.fetch.mockImplementation((url: string, init: RequestInit) =>
      answer(new URL(url), { ...init, headers: new Headers(init.headers) }),
    );
  }
  /** The keys the service was called with. */
  const keysUsed = () =>
    mocks.fetch.mock.calls.map(([, init]) => {
      const headers = new Headers(init.headers);
      return headers.get('xi-api-key') ?? headers.get('authorization')?.replace('Bearer ', '');
    });

  async function post(ownerId: string, path: string, body: unknown, init: RequestInit = {}) {
    const response = await kernel.fetch(ownerId, path, {
      method: 'POST',
      body: JSON.stringify(body),
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers },
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  const refusal = (status: number, code: string) => ({ status, body: { error: { code } } });

  it('is listed among the features', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('speech');
  });

  it("speaks and listens with the owner's own service, and records the speech once", async () => {
    const [ada, ben] = [owner(), owner()];
    const speech = await kernel.as(ada).synthesizeSpeech({ body: { text: TEXT, voice: 'Rachel' } });
    expect(speech).toEqual({ audio: MP3.toString('base64'), format: 'mp3' });
    const heard = await kernel.as(ben).transcribe({ body: { ...recorded, language: 'en' } });
    expect(heard).toEqual({ text: 'What is a cell?' });
    expect(keysUsed()).toEqual([keyOf(ada), keyOf(ben)]);
    expect(mocks.usage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'tts', quantity: TEXT.length }),
    );
  });

  it("takes a host's own fields, which change nothing in the call and are not logged", async () => {
    const id = owner();
    const lines: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args));
    }
    const metadata = { voice: 'host-voice', course: 'host-course-7' };
    await kernel.as(id).synthesizeSpeech({ body: { text: TEXT, voice: 'Rachel' } });
    await kernel.as(id).synthesizeSpeech({ body: { text: TEXT, voice: 'Rachel', metadata } });
    const [plain, marked] = mocks.fetch.mock.calls.map(([url, init]) => [String(url), init.body]);
    expect(marked).toEqual(plain);
    const [first, second] = mocks.usage.mock.calls;
    expect(second).toEqual(first);
    expect(await kernel.as(id).transcribe({ body: { ...recorded, metadata } })).toEqual({
      text: 'What is a cell?',
    });
    expect(JSON.stringify(lines)).not.toContain('host-');

    mocks.fetch.mockClear();
    const tooLong = { note: 'x'.repeat(257) };
    for (const [path, body] of [
      ['/v1/speech', { text: TEXT, metadata: tooLong }],
      ['/v1/transcriptions', { ...recorded, metadata: tooLong }],
    ] as const) {
      expect(await post(id, path, body)).toMatchObject(refusal(400, 'INVALID_REQUEST'));
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("serves a visitor without a workspace with the deployment's service", async () => {
    // A new visitor: the web server made the owner for this very request.
    const principal = { ...servicePrincipal(visitor()), assurance: 'minted' as const };
    const response = await fetch(`${kernel.connection.url}/v1/speech`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${SERVICE_KEY}`,
        'x-openmaic-principal': encodePrincipal(principal),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: TEXT, voice: 'Rachel' }),
    });
    expect(response.status).toBe(200);

    // A known visitor who saved no settings shares it too, but not its voices.
    setWorkspaceLayerLoaderForTests(async () => null);
    const known = kernel.as(visitor());
    await known.synthesizeSpeech({ body: { text: TEXT, voice: 'Rachel' } });
    expect(keysUsed()).toEqual([SHARED_KEY, SHARED_KEY]);
    expect(await known.listVoices({ provider: 'elevenlabs-tts' })).toEqual({
      voices: [],
      canDelete: false,
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses a retired owner everything, without a call to a service', async () => {
    const retired = visitor();
    await kernel.as(retired).createCourse({ idempotencyKey: 'before', body: { name: 'Before' } });
    await claimOwner(retired, owner(), { toKind: 'user' });
    const answers = [
      await post(retired, '/v1/speech', { text: TEXT }),
      await post(retired, '/v1/transcriptions', recorded),
      await post(retired, '/v1/voices', { voiceId: 'Me', referenceAudio: recorded.audio }),
      await post(retired, '/v1/voices/mine/delete', { provider: 'elevenlabs-tts', kind: 'clone' }),
      await kernel.fetch(retired, '/v1/voices?provider=elevenlabs-tts').then(async (list) => ({
        status: list.status,
        body: await list.json(),
        headers: list.headers,
      })),
    ];
    for (const answer of answers) expect(answer).toMatchObject(refusal(403, 'OWNER_RETIRED'));
    expect(answers[0]!.headers.getSetCookie().join()).toContain('Max-Age=0');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('refuses what is too large or too long before it goes to a service', async () => {
    const id = owner();
    const limit = 25 * 1024 * 1024;
    const over = { ...recorded, audio: Buffer.alloc(limit + 1).toString('base64') };
    expect(await post(id, '/v1/transcriptions', over)).toMatchObject(
      refusal(413, 'ASR_INPUT_TOO_LARGE'),
    );
    expect(
      await post(id, '/v1/voices', { voiceId: 'Me', referenceAudio: over.audio }),
    ).toMatchObject(refusal(413, 'ASR_INPUT_TOO_LARGE'));
    expect(await post(id, '/v1/transcriptions', { ...recorded, audio: 'AAA' })).toMatchObject(
      refusal(400, 'INVALID_REQUEST'),
    );
    expect(await post(id, '/v1/speech', { text: 'a'.repeat(100_001) })).toMatchObject(
      refusal(400, 'INVALID_REQUEST'),
    );
    expect(mocks.fetch).not.toHaveBeenCalled();

    // The largest recording there is does go.
    const largest = { ...recorded, audio: Buffer.alloc(limit).toString('base64') };
    expect((await post(id, '/v1/transcriptions', largest)).status).toBe(200);
  });

  it('refuses a recording longer than the service takes, unsent', async () => {
    setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: {
        providers: {
          speech: { preset: 'qwen-tts', apiKey: 'mine' },
          listening: { preset: 'deepseek-asr', apiKey: 'mine' },
        },
        slots: { tts: 'speech:qwen3-tts-flash', asr: 'listening' },
      },
    }));
    const long = wav(301).toString('base64');
    expect(
      await post(owner(), '/v1/transcriptions', { audio: long, mimeType: 'audio/wav' }),
    ).toMatchObject(refusal(413, 'ASR_INPUT_TOO_LARGE'));
    expect(
      await post(owner(), '/v1/voices', { voiceId: 'My voice', referenceAudio: long }),
    ).toMatchObject(refusal(400, 'QWEN_VC_REFERENCE_AUDIO_INVALID'));
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('says that a voice is unknown to the service', async () => {
    service(async () => Response.json({ detail: { code: 'voice_not_found' } }, { status: 404 }));
    expect(await post(owner(), '/v1/speech', { text: TEXT, voice: 'gone' })).toMatchObject(
      refusal(404, 'TTS_VOICE_UNAVAILABLE'),
    );
    expect(mocks.usage).not.toHaveBeenCalled();
  });

  it("neither shows, speaks nor deletes a voice of another owner's account", async () => {
    const [ada, ben] = [owner(), owner()];
    const adas = {
      voice_id: 'voice-of-ada',
      name: 'Ada',
      category: 'cloned',
      is_owner: true,
    };
    service(async (url, { headers, method }) => {
      const mine = headers.get('xi-api-key') === keyOf(ada);
      if (method === 'DELETE') return Response.json({ status: 'ok' });
      if (url.pathname.includes('/text-to-speech/')) {
        return mine
          ? new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } })
          : Response.json({ detail: { code: 'voice_not_found' } }, { status: 404 });
      }
      return Response.json({ voices: mine ? [adas] : [], has_more: false });
    });
    const target = { provider: 'elevenlabs-tts', service: 'speech' };
    const { voices } = await kernel.as(ada).listVoices(target);
    expect(voices.map(({ id }) => id)).toEqual([adas.voice_id]);
    expect((await kernel.as(ben).listVoices(target)).voices).toEqual([]);
    expect(await post(ben, '/v1/speech', { text: TEXT, voice: adas.voice_id })).toMatchObject(
      refusal(404, 'TTS_VOICE_UNAVAILABLE'),
    );
    expect(
      await post(ben, `/v1/voices/${adas.voice_id}/delete`, { ...target, kind: 'clone' }),
    ).toMatchObject(refusal(502, 'UPSTREAM_ERROR'));
    expect(mocks.fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toEqual([]);

    await kernel.as(ada).deleteVoice({ id: adas.voice_id, body: { ...target, kind: 'clone' } });
    expect(mocks.fetch.mock.calls.at(-1)![1].method).toBe('DELETE');
  });

  it('refuses a page whose settings have moved on', async () => {
    const id = owner();
    const list = (query: string) =>
      kernel.fetch(id, `/v1/voices?provider=elevenlabs-tts&${query}`).then(async (answer) => ({
        status: answer.status,
        body: await answer.json(),
      }));
    expect(await list('service=speech&expectedSeq=2')).toMatchObject(refusal(409, 'CONFLICT'));
    expect(await list('service=other&expectedSeq=3')).toMatchObject(refusal(409, 'CONFLICT'));
    expect(
      await post(id, '/v1/voices', {
        voiceId: 'Me',
        referenceAudio: recorded.audio,
        expectedSeq: 2,
      }),
    ).toMatchObject(refusal(409, 'CONFLICT'));
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('tells a failed service by its code, and logs neither text, recording nor key', async () => {
    const id = owner();
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' '))),
    );
    // A service that repeats all it was sent.
    service(async (_url, init) => {
      const sent = typeof init.body === 'string' ? init.body : recorded.audio;
      const key = init.headers.get('xi-api-key') ?? init.headers.get('authorization');
      return new Response(`cannot process ${sent} for ${key}`, { status: 400 });
    });
    expect(await post(id, '/v1/speech', { text: TEXT, voice: 'Rachel' })).toMatchObject(
      refusal(500, 'GENERATION_FAILED'),
    );
    expect(await post(id, '/v1/transcriptions', recorded)).toMatchObject(
      refusal(500, 'TRANSCRIPTION_FAILED'),
    );
    await post(id, '/v1/voices', {
      voiceId: 'Me',
      referenceAudio: wav(12).toString('base64'),
      referenceText: TEXT,
    });
    for (const spy of spies) spy.mockRestore();
    const logged = lines.join('\n');
    expect(logged).toContain('TTS generation failed');
    expect(logged).toContain('Transcription failed');
    expect(logged).toContain('Voice registration failed');
    for (const secret of [TEXT, TEXT.slice(0, 24), recorded.audio.slice(0, 24), keyOf(id)]) {
      expect(logged).not.toContain(secret);
    }
    expect(mocks.usage).not.toHaveBeenCalled();
  });

  /** A service that answers nothing; tells the signal of each call it got. */
  function silentService(): AbortSignal[] {
    const calls: AbortSignal[] = [];
    service(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          calls.push(signal!);
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        }),
    );
    return calls;
  }

  it.each([
    ['a transcription', '/v1/transcriptions', recorded],
    ['resumable speech', '/v1/speech', { text: TEXT, voice: 'Rachel', resumable: true }],
    [
      'a registration',
      '/v1/voices',
      { voiceId: 'Me', referenceAudio: wav(12).toString('base64'), referenceText: TEXT },
    ],
  ])('ends %s at the service when the caller goes away', async (_what, path, body) => {
    const calls = silentService();
    const caller = new AbortController();
    const waiting = post(owner(), path, body, { signal: caller.signal });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.aborted).toBe(false);
    caller.abort();
    await expect(waiting).rejects.toThrow();
    await vi.waitFor(() => expect(calls[0]!.aborted).toBe(true));
    expect(calls).toHaveLength(1);
    expect(mocks.usage).not.toHaveBeenCalled();
  });

  it('finishes and records other speech whose caller went away, as it was billed', async () => {
    let answer!: (response: Response) => void;
    service(() => new Promise((resolve) => (answer = resolve)));
    const caller = new AbortController();
    const waiting = post(
      owner(),
      '/v1/speech',
      { text: TEXT, voice: 'Rachel' },
      { signal: caller.signal },
    );
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    caller.abort();
    await expect(waiting).rejects.toThrow();
    answer(new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } }));
    await vi.waitFor(() => expect(mocks.usage).toHaveBeenCalledOnce());
  });
});
