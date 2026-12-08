import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { POST as chat } from '@/app/api/chat/pi/route';
import { POST as verifyModel } from '@/app/api/verify-model/route';
import { POST as tts } from '@/app/api/generate/tts/route';
import { POST as voice } from '@/app/api/generate/voice/route';
import { POST as transcription } from '@/app/api/transcription/route';
import { POST as parsePdf } from '@/app/api/parse-pdf/route';
import { POST as verifyPdf } from '@/app/api/verify-pdf-provider/route';
import { POST as probeModels } from '@/app/api/provider/probe-models/route';
import { POST as azureVoices } from '@/app/api/azure-voices/route';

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
}

beforeEach(() => {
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
