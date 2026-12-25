import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { POST as chat } from '@/app/api/chat/pi/route';
import { POST as verifyModel } from '@/app/api/verify-model/route';
import { POST as tts } from '@/app/api/generate/tts/route';
import {
  DELETE as deleteVoice,
  GET as listVoices,
  POST as voice,
} from '@/app/api/generate/voice/route';
import { POST as transcription } from '@/app/api/transcription/route';
import { POST as parsePdf } from '@/app/api/parse-pdf/route';
import { POST as verifyPdf } from '@/app/api/verify-pdf-provider/route';
import { POST as probeModels } from '@/app/api/provider/probe-models/route';
import { POST as azureVoices } from '@/app/api/azure-voices/route';

const transports = vi.hoisted(() => ({
  generateTTS: vi.fn(),
  transcribeAudio: vi.fn(),
  extractDocument: vi.fn(),
}));

vi.mock('@/lib/audio/tts-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/tts-providers')>()),
  generateTTS: transports.generateTTS,
}));
vi.mock('@/lib/audio/asr-providers', async (original) => ({
  ...(await original<typeof import('@/lib/audio/asr-providers')>()),
  transcribeAudio: transports.transcribeAudio,
}));
vi.mock('@/lib/document', async (original) => ({
  ...(await original<typeof import('@/lib/document')>()),
  extractDocument: transports.extractDocument,
  documentArtifactToParsedPdfContent: () => ({ text: 'parsed', images: [], metadata: {} }),
}));

const url = 'http://localhost/api/test';
const marker = 'retired-value-must-not-be-echoed';
const json = (value: unknown) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  }) as NextRequest;
const form = (key: string, value: string | File) => {
  const data = new FormData();
  data.set('audio', new File(['audio'], 'audio.wav'));
  data.set('pdf', new File(['pdf'], 'file.pdf'));
  data.set(key, value);
  return new Request(url, { method: 'POST', body: data }) as NextRequest;
};

const routes = [
  [
    'chat/pi',
    chat,
    [
      'model',
      'apiKey',
      'baseUrl',
      'providerType',
      'webSearchProviderId',
      'webSearchApiKey',
      'webSearchBaseUrl',
      'webSearchModelId',
    ],
  ],
  ['verify-model', verifyModel, ['model', 'apiKey', 'baseUrl', 'providerType']],
  ['generate/tts', tts, ['ttsProviderId', 'ttsApiKey', 'ttsBaseUrl', 'ttsModelId']],
  ['generate/voice', voice, ['providerId', 'ttsApiKey', 'ttsBaseUrl', 'ttsModelId']],
  [
    'verify-pdf-provider',
    verifyPdf,
    ['providerId', 'apiKey', 'baseUrl', 'accessKeyId', 'accessKeySecret'],
  ],
  ['provider/probe-models', probeModels, ['baseUrl', 'apiKey', 'modelsUrl']],
] as const;

async function refused(response: Response, field?: string) {
  expect(response.status).toBe(400);
  const error = await response.json();
  expect(error.errorCode).toBe('INVALID_REQUEST');
  expect(error.error).toContain('#migrating-from-the-legacy-configuration');
  if (field) expect(error.error).toContain(field);
  expect(error.error).not.toContain(marker);
  expect(fetch).not.toHaveBeenCalled();
  for (const transport of Object.values(transports)) expect(transport).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected upstream call')));
});
afterEach(() => {
  vi.unstubAllGlobals();
  setDeploymentConfigForTests();
});

describe.each([true, false])('retired fields with allowUserKeys=%s', (allowUserKeys) => {
  beforeEach(() => {
    setDeploymentConfigForTests({
      layer: { source: 'deployment', config: { allowUserKeys } },
      legacy: false,
      notices: [],
    });
  });

  for (const [route, handler, fields] of routes) {
    it.each([...fields])(`${route} rejects %s`, async (field) => {
      await refused(await handler(json({ [field]: marker })), field);
    });
  }

  for (const [route, handler, fields] of [
    ['transcription', transcription, ['providerId', 'modelId', 'apiKey', 'baseUrl']],
    ['parse-pdf', parsePdf, ['providerId', 'apiKey', 'baseUrl']],
  ] as const) {
    it.each([...fields])(`${route} rejects string and File values for %s`, async (field) => {
      await refused(await handler(form(field, marker)), field);
      await refused(await handler(form(field, new File([marker], 'field.txt'))), field);
    });
  }

  it('returns a migration response for Azure voice discovery, including an empty body', async () => {
    await refused(await azureVoices());
  });
});

it.each([1, true, {}, []])('rejects a non-string connection field %j', async (apiKey) => {
  await refused(await chat(json({ apiKey })), 'apiKey');
});

it.each([true, {}, ' x'])('rejects invalid saved provider references %j', async (provider) => {
  const response = await verifyModel(json({ provider, model: 'gpt-5' }));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    errorCode: 'INVALID_REQUEST',
    error: 'Invalid provider id',
  });
});

it.each([null, '', ' '])('treats an empty provider reference %j as absent', async (provider) => {
  await refused(await verifyModel(json({ provider, model: 'bedrock:old-model' })), 'model');
});

it('rejects retired fields even when a saved provider or preview is present', async () => {
  await refused(await tts(json({ previewProvider: 'speech', ttsApiKey: marker })), 'ttsApiKey');
  await refused(
    await verifyModel(json({ provider: 'chat', model: 'gpt-5', apiKey: marker })),
    'apiKey',
  );
  await refused(await verifyPdf(json({ provider: 'pdf', baseUrl: marker })), 'baseUrl');
  await refused(await probeModels(json({ provider: 'chat', modelsUrl: marker })), 'modelsUrl');
  const data = new FormData();
  data.set('previewProvider', 'speech');
  data.set('apiKey', marker);
  await refused(
    await transcription(new Request(url, { method: 'POST', body: data }) as NextRequest),
    'apiKey',
  );
});

describe('retained media requests', () => {
  beforeEach(() => {
    setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: {
            speech: { preset: 'openai-tts', apiKey: 'slot-key' },
            preview: { preset: 'openai-tts', apiKey: 'preview-key', models: ['gpt-4o-mini-tts'] },
            listen: { preset: 'openai-whisper', apiKey: 'listen-key' },
            'listen-preview': {
              preset: 'openai-whisper',
              apiKey: 'listen-preview-key',
              models: ['whisper-1'],
            },
            pdf: { preset: 'mineru-cloud', apiKey: 'document-key' },
          },
          slots: { tts: 'speech:gpt-4o-mini-tts', asr: 'listen:whisper-1', document: 'pdf' },
        },
      },
      legacy: false,
      notices: [],
    });
    transports.generateTTS.mockResolvedValue({ audio: new Uint8Array([1]), format: 'wav' });
    transports.transcribeAudio.mockResolvedValue({ text: 'transcribed' });
    transports.extractDocument.mockResolvedValue({});
  });

  it.each([false, true])('uses saved speech credentials for TTS (preview=%s)', async (preview) => {
    const response = await tts(
      json({
        text: 'Hello',
        audioId: 'audio-1',
        ttsVoice: 'alloy',
        ttsApiKey: '  ',
        ...(preview ? { previewProvider: 'preview', previewModel: 'gpt-4o-mini-tts' } : {}),
      }),
    );
    expect(response.status).toBe(200);
    expect(transports.generateTTS).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai-tts',
        modelId: 'gpt-4o-mini-tts',
        apiKey: preview ? 'preview-key' : 'slot-key',
      }),
      'Hello',
    );
  });

  it.each([false, true])('uses saved ASR credentials (preview=%s)', async (preview) => {
    const data = new FormData();
    data.set('audio', new File(['audio'], 'audio.wav'));
    data.set('language', 'en');
    data.set('modelId', ' ');
    if (preview) {
      data.set('previewProvider', 'listen-preview');
      data.set('previewModel', 'whisper-1');
    }
    const response = await transcription(
      new Request(url, { method: 'POST', body: data }) as NextRequest,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: 'transcribed' });
    expect(transports.transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai-whisper',
        modelId: 'whisper-1',
        apiKey: preview ? 'listen-preview-key' : 'listen-key',
        language: 'en',
      }),
      expect.any(File),
    );
  });

  it('keeps the voice service expectation on GET and DELETE', async () => {
    const list = await listVoices(new NextRequest(`${url}?providerId=other`));
    const remove = await deleteVoice(
      new NextRequest(url, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: 'other', voiceId: 'voice', kind: 'clone' }),
      }),
    );
    for (const response of [list, remove]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: 'The active speech service has changed.',
      });
    }
  });

  it('keeps the explicit local PDF choice even with a remote slot', async () => {
    expect((await parsePdf(form('providerId', 'unpdf'))).status).toBe(200);
    expect(transports.extractDocument.mock.calls[0]?.[0].config).toEqual({
      providerId: 'unpdf',
      managed: true,
      signal: expect.any(AbortSignal),
    });
  });

  it('falls back to local PDF parsing with no slot', async () => {
    setDeploymentConfigForTests({ layer: null, legacy: false, notices: [] });
    expect((await parsePdf(form('apiKey', ''))).status).toBe(200);
    expect(transports.extractDocument.mock.calls[0]?.[0].config).toEqual({
      providerId: 'unpdf',
      managed: true,
      signal: expect.any(AbortSignal),
    });
  });
});
