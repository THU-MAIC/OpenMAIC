/**
 * What the routes of the classroom, of speech, of PDF reading and of the
 * project course answer when their service fails: the text of the service,
 * without the key and the address it was called with, and a code where the
 * screen chooses its sentence by one.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failing = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audio/asr-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/asr-providers')>()),
  transcribeAudio: failing,
}));
vi.mock('@/lib/server/generation/steps/narration', async (original) => ({
  ...(await original<typeof import('@/lib/server/generation/steps/narration')>()),
  synthesizeNarration: failing,
}));
vi.mock('@/lib/document/extract', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  extractDocument: failing,
}));
vi.mock('@/lib/audio/voice-registration', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getVoiceRegistrationAdapter: () => ({
    supportsRegistration: () => true,
    voiceExists: failing,
  }),
}));

import { OLIVE_API_BASE_URL } from '@/lib/config/olive';
import { createSSEResponse } from '@/lib/pbl/v2/api/sse';
import { modelFailureEvent } from '@/lib/pbl/v2/api/model-failure';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { POST as parsePdf } from '@/app/api/parse-pdf/route';
import { POST as speak } from '@/app/api/generate/tts/route';
import { POST as registerVoice } from '@/app/api/generate/voice/route';
import { POST as transcribe } from '@/app/api/transcription/route';

const KEY = 'sk-service-key';
const ADDRESS = 'https://service.example.test/v1';
const service = (preset: string) => ({ preset, apiKey: KEY, baseUrl: ADDRESS });

beforeEach(() => {
  failing.mockRejectedValue(new Error(`POST ${ADDRESS}/x with ${KEY}: refused`));
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          asr: { ...service('openai-whisper'), models: ['whisper-1'] },
          tts: service('voxcpm-tts'),
          pdf: service('mineru'),
        },
        slots: { asr: 'asr:whisper-1', tts: 'tts', document: 'pdf' },
      },
    },
    legacy: false,
    notices: [],
  } as never);
});
afterEach(() => setDeploymentConfigForTests());

const form = (name: string, file: File) => {
  const body = new FormData();
  body.append(name, file);
  return new NextRequest('http://localhost/api', { method: 'POST', body });
};
const json = (body: unknown) =>
  new NextRequest('http://localhost/api', { method: 'POST', body: JSON.stringify(body) });

describe('the text of a failed service', () => {
  it.each([
    ['transcription', () => transcribe(form('audio', new File(['a'], 'a.mp3')))],
    ['speech', () => speak(json({ text: 'Hello', audioId: 'a1' }))],
    ['a voice', () => registerVoice(json({ voiceId: 'v1', referenceAudioBase64: 'AAAA' }))],
    [
      'a PDF',
      () => parsePdf(form('pdf', new File(['%PDF'], 'a.pdf', { type: 'application/pdf' }))),
    ],
  ])('names neither key nor address: %s', async (_name, call) => {
    const answer = await call();
    const text = await answer.text();
    expect(failing).toHaveBeenCalled();
    expect(answer.status).toBe(500);
    expect(text).toContain('POST [address]/x with [key]: refused');
  });

  it('names neither in the stream of the project course, and says why by a code', async () => {
    async function* events() {
      yield modelFailureEvent(
        Object.assign(new Error(`${ADDRESS}: bad key ${KEY}`), { statusCode: 401 }),
        'LLM_ERROR',
      );
      throw new Error(`lost ${ADDRESS}`);
    }
    const text = await createSSEResponse(events(), {
      connections: [{ apiKey: KEY, baseUrl: ADDRESS }],
    }).text();
    expect(text).toContain('{"code":"PROVIDER_AUTH_FAILED","message":"[address]: bad key [key]"}');
    expect(text).toContain('{"code":"STREAM_ERROR","message":"lost [address]"}');
    expect(text).not.toContain('cause');
  });

  it('says in the project course that the connection of a plan expired', async () => {
    async function* events() {
      yield modelFailureEvent(
        Object.assign(new Error('refused'), { statusCode: 401 }),
        'LLM_ERROR',
      );
    }
    const text = await createSSEResponse(events(), {
      connections: [{ apiKey: KEY, baseUrl: OLIVE_API_BASE_URL }],
    }).text();
    expect(text).toContain('{"code":"PLAN_CONNECTION_EXPIRED","message":"refused"}');
  });
});
