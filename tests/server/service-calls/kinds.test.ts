/** Every kind of service reaches the hook through the function the application calls it with. */
import { PDFDocument } from 'pdf-lib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { transcribeAudio } from '@/lib/audio/asr-providers';
import { generateTTS } from '@/lib/audio/tts-providers';
import { getVoiceRegistrationAdapter } from '@/lib/audio/voice-registration';
import { pdfDocumentExtractorProviders } from '@/lib/document/extractors/pdf';
import { DOCUMENT_MIME_TYPES } from '@/lib/document/mime';
import { parsePDF } from '@/lib/pdf/pdf-providers';
import { fetchAndExtractUrl } from '@/lib/server/agent-runtime/fetch-url';
import { generateVideoStep, type VideoProviderTask } from '@/lib/server/generation/steps/video';
import { generateImage } from '@/lib/server/media/image-registry';
import { withMediaProviderFetch } from '@/lib/server/media-provider-fetch';
import { runSourceExtraction } from '@/lib/server/material-extraction/extract';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import { resetServiceCallsForTests } from '@/lib/server/service-calls/registry';
import { searchWeb } from '@/lib/web-search';

import { REFUSAL, registerHost, sendJson, startService, type Service } from './_service';

vi.mock('@/lib/server/usage-storage', () => ({ recordGenerationUsage: vi.fn() }));

const docmind = vi.hoisted(() => ({
  submit: vi.fn(async () => ({ body: { data: { id: 'job-1' } } })),
  status: vi.fn(async () => ({ body: { data: { status: 'success' } } })),
  result: vi.fn(async () => ({
    body: { data: { layouts: [{ type: 'text', markdownContent: 'Hello' }] } },
  })),
}));
vi.mock('@alicloud/docmind-api20220711', () => {
  class Request {
    constructor(readonly fields: unknown) {}
  }
  return {
    default: class {
      submitDocParserJobAdvance = docmind.submit;
      queryDocParserStatus = docmind.status;
      getDocParserResult = docmind.result;
    },
    SubmitDocParserJobAdvanceRequest: Request,
    QueryDocParserStatusRequest: Request,
    GetDocParserResultRequest: Request,
  };
});

let service: Service;
beforeAll(async () => {
  service = await startService();
});
afterAll(() => service.close());
beforeEach(() => {
  vi.stubEnv('ALLOW_LOCAL_NETWORKS', 'true');
  resetServiceCallsForTests();
  service.received.length = 0;
  service.answer = (_request, response) => sendJson(response, {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetServiceCallsForTests();
});

const connection = () => ({ apiKey: 'key', baseUrl: service.url, managed: true });
const pdf = Buffer.from('%PDF-1.4');

const CALLS: Record<string, { told: object; call: () => Promise<unknown> }> = {
  speech: {
    told: { kind: 'tts', purpose: 'speech' },
    call: () => generateTTS({ providerId: 'openai-tts', voice: 'alloy', ...connection() }, 'Hello'),
  },
  'a voice clone': {
    told: { kind: 'tts', purpose: 'voice-lookup' },
    call: () => getVoiceRegistrationAdapter('voxcpm-tts')!.voiceExists(connection(), 'voice-1'),
  },
  transcription: {
    told: { kind: 'asr', purpose: 'transcription' },
    call: () =>
      transcribeAudio(
        { providerId: 'openai-whisper', modelId: 'whisper-1', ...connection() },
        Buffer.from('sound'),
      ),
  },
  'an image': {
    told: { kind: 'image', purpose: 'image' },
    call: () =>
      generateImage(
        withMediaProviderFetch(
          { providerId: 'openai-image', model: 'gpt-image-2', ...connection() } as const,
          true,
        ),
        { prompt: 'A river' },
      ),
  },
  'a search': {
    told: { kind: 'web-search', purpose: 'search' },
    call: () => searchWeb({ providerId: 'tavily', query: 'tides', ...connection() }),
  },
  'a hosted page reader': {
    told: { kind: 'web-fetch', purpose: 'page-reading' },
    call: () =>
      fetchAndExtractUrl('https://example.com/', {
        providerId: 'jina',
        credentials: { apiKey: 'key', baseUrl: service.url },
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      } as never),
  },
  'document parsing': {
    told: {
      kind: 'document',
      purpose: 'document-parsing',
      document: { id: expect.any(String) },
    },
    call: () => parsePDF({ providerId: 'olive-document', ...connection() }, pdf),
  },
};

describe.each(Object.entries(CALLS))('%s', (_name, { told, call }) => {
  it('passes the hook once and is refused by it', async () => {
    const calls = registerHost();
    // What the service answers does not matter here.
    await call().catch(() => undefined);
    expect(calls).toEqual([{ ...told, callId: expect.any(String), followUp: false }]);
    expect(service.received).toHaveLength(1);

    resetServiceCallsForTests();
    service.received.length = 0;
    registerHost(async () => REFUSAL);
    const error = await call().catch((caught: unknown) => caught);
    expect(serviceCallRefusal(error)).toMatchObject({ status: 402, code: 'QUOTA_USED_UP' });
    expect(service.received).toEqual([]);
  });
});

it.each(['speech', 'document parsing'])(
  '%s is sent with the body the host gives it',
  async (name) => {
    registerHost(async (_context, request, next) =>
      next(new Request(request, { body: '{"by":"the host"}' })),
    );
    await CALLS[name].call().catch(() => undefined);
    expect(service.received).toHaveLength(1);
    expect(service.received[0].body).toBe('{"by":"the host"}');
  },
);

describe('a search', () => {
  it.each(['tavily', 'claude'] as const)('by %s is a search, also when refused', async (id) => {
    const search = () => searchWeb({ providerId: id, query: 'tides', ...connection() } as never);
    const calls = registerHost(async () => REFUSAL);
    const error = await search().catch((caught: unknown) => caught);
    expect(serviceCallRefusal(error)).toMatchObject({ code: 'QUOTA_USED_UP' });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toMatchObject({ kind: 'web-search', purpose: 'search' });
    expect(service.received).toEqual([]);
  });
});

describe('a video', () => {
  const step = (more: object = {}) =>
    generateVideoStep(
      {
        options: { prompt: 'A river' },
        connection: {
          providerId: 'seedance',
          modelId: 'doubao-seedance-2-0-260128',
          ...connection(),
          managed: false,
        } as never,
        ...more,
      },
      { log: { info() {}, warn() {}, error() {}, debug() {} } as never },
    );
  const answerVideo: Service['answer'] = ({ method }, response) =>
    sendJson(
      response,
      method === 'POST'
        ? { id: 'task-1' }
        : {
            id: 'task-1',
            model: 'doubao-seedance-2-0-260128',
            status: 'succeeded',
            content: { video_url: 'https://cdn.example.com/a.mp4' },
            duration: 5,
          },
    );

  it('keeps the id of its submission while it is waited for, after a restart too', async () => {
    // Only the wait between two polls is cut short: the requests go over a real socket.
    const later = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (run: () => void, delay?: number, ...rest: []) =>
      later(run, delay === 5_000 ? 0 : delay, ...rest),
    );
    service.answer = answerVideo;
    const calls = registerHost();
    let task: VideoProviderTask | undefined;
    await step({ onProviderTask: (submitted: VideoProviderTask) => void (task = submitted) });
    const [{ callId }] = calls;
    expect(calls.map((call) => [call.kind, call.callId, call.followUp])).toEqual([
      ['video', callId, false],
      ['video', callId, true],
    ]);
    expect(task).toMatchObject({ taskId: 'task-1', callId });

    // Another process: only what was stored with the task is left.
    calls.length = 0;
    const { callId: _stored, ...older } = task!;
    await step({ resume: JSON.parse(JSON.stringify(task)) });
    await step({ resume: older });
    expect(calls.map((call) => [call.callId, call.followUp])).toEqual([
      [callId, true],
      ['seedance:task-1', true],
    ]);
  });
});

const extractor = (id: string) =>
  pdfDocumentExtractorProviders.find((provider) => provider.id === id)!;

// The provider parses in this process.
const services = pdfDocumentExtractorProviders.filter(({ id }) => id !== 'unpdf');

describe.each(services.map(({ id }) => id))('a file parsed with %s', (id) => {
  it.each(['pdf', 'docx'] as const)('is refused by the host: %s', async (type) => {
    const calls = registerHost(async () => REFUSAL);
    const extracting = extractor(id).extract({
      buffer: pdf,
      fileName: `file.${type}`,
      mimeType: DOCUMENT_MIME_TYPES[type],
      config: { providerId: id, accessKeyId: 'id', accessKeySecret: 'secret', ...connection() },
    });
    const error = await extracting.catch((caught: unknown) => caught);
    expect(serviceCallRefusal(error)).toMatchObject({ code: 'QUOTA_USED_UP' });
    expect(calls).toHaveLength(1);
    expect(service.received).toEqual([]);
  });
});

it('a refused file is not parsed by another provider', async () => {
  registerHost(async () => REFUSAL);
  const builtIn = vi.fn();
  const plan = {
    kind: 'document',
    input: { buffer: pdf, mimeType: DOCUMENT_MIME_TYPES.pdf },
    services: {},
    candidates: [
      { id: 'unpdf', extract: async () => Promise.reject(new Error('no text')) },
      { id: 'deepseek-ocr', extract: () => CALLS['document parsing'].call() },
      { id: 'unpdf', extract: builtIn },
    ],
  } as never;
  const error = await runSourceExtraction(plan, 'file.pdf').catch((caught: unknown) => caught);
  expect(serviceCallRefusal(error)).toMatchObject({ code: 'QUOTA_USED_UP' });
  expect(builtIn).not.toHaveBeenCalled();
});

describe('a PDF that is sent in parts', () => {
  const parse = async () => {
    const long = await PDFDocument.create();
    for (let page = 0; page < 5; page += 1) long.addPage();
    return extractor('mineru').extract({
      buffer: Buffer.from(await long.save()),
      mimeType: DOCUMENT_MIME_TYPES.pdf,
      config: { providerId: 'mineru', ...connection() },
    });
  };
  beforeEach(() => {
    vi.stubEnv('PDF_MINERU_CHUNK_PAGES', '2');
    vi.stubEnv('PDF_MINERU_CHUNK_CONCURRENCY', '1');
    service.answer = (_request, response) =>
      sendJson(response, { results: { document: { md_content: 'Text', content_list: [] } } });
  });

  it('is one document, whose parts name their pages', async () => {
    const calls = registerHost();
    await parse();
    await parse();
    const [first, second] = [calls.slice(0, 3), calls.slice(3)];
    expect(first.map(({ document }) => document?.pages)).toEqual([
      { first: 1, last: 2, total: 5 },
      { first: 3, last: 4, total: 5 },
      { first: 5, last: 5, total: 5 },
    ]);
    expect(new Set(first.map(({ document }) => document?.id)).size).toBe(1);
    expect(new Set(first.map(({ callId }) => callId)).size).toBe(3);
    expect(first.every(({ followUp }) => !followUp)).toBe(true);
    expect(second[0].document?.id).not.toBe(first[0].document?.id);
  });

  it('ends with the first part the host refuses', async () => {
    const calls = registerHost(async () => REFUSAL);
    const error = await parse().catch((caught: unknown) => caught);
    expect(serviceCallRefusal(error)).toMatchObject({ code: 'QUOTA_USED_UP' });
    expect(calls).toHaveLength(1);
  });
});

describe('a document parsed through the SDK of its service', () => {
  it('is one piece of work: the submission, the wait and the result', async () => {
    const calls = registerHost();
    const parse = () =>
      parsePDF({ providerId: 'alidocmind', accessKeyId: 'id', accessKeySecret: 'secret' }, pdf);
    await parse();
    expect(calls.map(({ followUp }) => followUp)).toEqual([false, true, true]);
    expect(new Set(calls.map(({ callId }) => callId)).size).toBe(1);

    resetServiceCallsForTests();
    docmind.submit.mockClear();
    registerHost(async () => REFUSAL);
    expect(serviceCallRefusal(await parse().catch((error: unknown) => error))).toBeDefined();
    expect(docmind.submit).not.toHaveBeenCalled();
  });
});
