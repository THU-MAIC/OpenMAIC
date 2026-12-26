// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Value } from 'typebox/value';

import { isVoiceUnavailableCode } from '@/lib/audio/provider-error';
import { courseNamedBy } from '@/lib/service-course';
import { speechErrorCode, synthesizeSpeech, transcribeRecording } from '@/lib/speech-client';
import { SynthesizeSpeechBody, TranscribeBody } from '@/runtime/contract';

const request = vi.fn<typeof fetch>();
const sent = () => JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body));

beforeEach(() => vi.stubGlobal('fetch', request));
afterEach(() => {
  request.mockReset();
  vi.unstubAllGlobals();
});

it("speaks as the page's own owner, no faster than the contract takes", async () => {
  request.mockImplementation(async () => Response.json({ audio: 'AQI=', format: 'mp3' }));
  const caller = new AbortController();
  const speech = await synthesizeSpeech({ text: 'Hello', speed: 1.5 }, caller.signal);
  expect(speech).toEqual({ audio: 'AQI=', format: 'mp3' });
  const [url, init] = request.mock.calls[0]!;
  expect(url).toBe('/api/v1/speech');
  expect(init).toMatchObject({ method: 'POST', credentials: 'include', cache: 'no-store' });
  expect(sent()).toEqual({ text: 'Hello', speed: 1.5 });

  await synthesizeSpeech({ text: 'Hello', speed: 10 });
  expect(sent()).toEqual({ text: 'Hello', speed: 4 });
});

it('gives a refusal the code by which a caller chooses another voice', async () => {
  request.mockResolvedValue(
    Response.json(
      { error: { code: 'TTS_VOICE_UNAVAILABLE', message: 'No such voice' } },
      { status: 404 },
    ),
  );
  const error = await synthesizeSpeech({ text: 'Hello' }).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ status: 404, errorCode: 'TTS_VOICE_UNAVAILABLE' });
  expect(isVoiceUnavailableCode(speechErrorCode(error))).toBe(true);
});

it('leaves a lost connection and a cancelled call as they are', async () => {
  const lost = new TypeError('Failed to fetch');
  request.mockRejectedValue(lost);
  await expect(synthesizeSpeech({ text: 'Hello' })).rejects.toBe(lost);
  expect(speechErrorCode(lost)).toBeUndefined();
});

it('does not send a recording too large for any service', async () => {
  const recording = new Blob(['a'], { type: 'audio/webm' });
  Object.defineProperty(recording, 'size', { value: 25 * 1024 * 1024 + 1 });
  const error = await transcribeRecording(recording, {}).catch((caught: unknown) => caught);
  expect(speechErrorCode(error)).toBe('ASR_INPUT_TOO_LARGE');
  expect(request).not.toHaveBeenCalled();
});

it("sends a host's fields as metadata, without those over the contract's limits", async () => {
  request.mockImplementation(async () => Response.json({ audio: 'AQI=', format: 'mp3', text: '' }));
  const kept = { text: 'a name of the request is free', ['n'.repeat(64)]: 'v'.repeat(256) };
  const metadata = { ...kept, ['n'.repeat(65)]: 'x', long: 'v'.repeat(257) };
  await synthesizeSpeech({ text: 'Hello', metadata });
  expect(sent()).toEqual({ text: 'Hello', metadata: kept });
  expect(Value.Check(SynthesizeSpeechBody, sent())).toBe(true);
  // The contract itself refuses them.
  expect(Value.Check(SynthesizeSpeechBody, { text: 'Hello', metadata })).toBe(false);

  const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`n${index}`, 'v']));
  await transcribeRecording(new Blob(['a'], { type: 'audio/webm' }), { metadata: many });
  expect(Object.keys(sent().metadata)).toHaveLength(16);
  expect(Value.Check(TranscribeBody, sent())).toBe(true);
  expect(Value.Check(TranscribeBody, { ...sent(), metadata: many })).toBe(false);
});

it('names the course that is open, and none outside of one', async () => {
  request.mockImplementation(async () => Response.json({ audio: 'AQI=', format: 'mp3', text: '' }));
  const named = () => courseNamedBy(new Headers(request.mock.calls.at(-1)?.[1]?.headers));
  await synthesizeSpeech({ text: 'Hello' }, undefined, 'course-1');
  expect(named()).toBe('course-1');
  await transcribeRecording(new Blob(['a']), {}, undefined, 'course-2');
  expect(named()).toBe('course-2');
  await synthesizeSpeech({ text: 'Hello' });
  expect(named()).toBeUndefined();
});
