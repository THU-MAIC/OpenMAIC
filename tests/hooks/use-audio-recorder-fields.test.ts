// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRANSCRIPTION_REQUEST_FIELDS, useAudioRecorder } from '@/lib/hooks/use-audio-recorder';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en-US', t: (key: string) => key }),
}));

const capabilities = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/model-settings/capabilities', () => ({ loadModelCapabilities: capabilities }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn, error: vi.fn() }),
}));
vi.mock('@/lib/store/settings', () => ({
  useSettingsStore: { getState: () => ({ asrLanguage: 'en' }) },
  resolveASRLanguage: () => 'en',
}));
vi.mock('@/lib/audio/wav-utils', () => ({
  normalizeASRUploadAudio: async (_provider: string, blob: Blob) => ({
    blob,
    fileName: 'recording.webm',
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeRecorder {
  state: RecordingState = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: MediaStream) {}
  start = vi.fn(() => {
    this.state = 'recording';
    this.ondataavailable?.({ data: new Blob(['voice'], { type: 'audio/webm' }) });
  });
  stop = vi.fn(() => {
    this.state = 'inactive';
    queueMicrotask(() => this.onstop?.());
  });
}

let root: Root | undefined;
let recorder: ReturnType<typeof useAudioRecorder>;
const onTranscription = vi.fn();
const onError = vi.fn();

function Probe({ fields }: { fields?: Record<string, string> }) {
  const value = useAudioRecorder({ onTranscription, onError, transcriptionFields: fields });
  useEffect(() => {
    recorder = value;
  }, [value]);
  return null;
}
async function render(fields?: Record<string, string>) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { fields })));
}

/** Records once and returns the form posted to the transcription route. */
async function recordAndUpload(): Promise<FormData> {
  await act(async () => recorder.startRecording());
  await act(async () => recorder.stopRecording());
  await vi.waitFor(() => expect(onTranscription).toHaveBeenCalledWith('hello'));
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(url).toBe('/api/transcription');
  return init?.body as FormData;
}

beforeEach(() => {
  capabilities.mockResolvedValue({
    asr: { registryId: 'openai-whisper', modelId: 'compatible-asr' },
  });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ text: 'hello' }) }),
  );
  onTranscription.mockClear();
  onError.mockClear();
  warn.mockClear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

describe('transcription request fields', () => {
  it('forwards an actual server call identifier without inventing one for ordinary transcripts', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ text: 'hello', callId: 'server-call' }),
    } as Response);
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() =>
      expect(onTranscription).toHaveBeenCalledWith('hello', { callId: 'server-call' }),
    );
  });
  it('sends only the audio and language by default', async () => {
    await render();
    const form = await recordAndUpload();
    expect([...form.keys()]).toEqual(['audio', 'language']);
    expect(form.get('audio')).toBeInstanceOf(File);
    expect(form.get('language')).toBe('en');
    expect(warn).not.toHaveBeenCalled();
  });

  it('appends caller fields after the required ones, using the value current at upload', async () => {
    await render({ courseId: 'course-1', sessionId: 'before' });
    await act(async () => recorder.startRecording());
    // The caller's context changes while the learner is still speaking.
    await render({ courseId: 'course-1', sessionId: 'after' });
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onTranscription).toHaveBeenCalledWith('hello'));
    const form = vi.mocked(fetch).mock.calls[0][1]?.body as FormData;
    expect([...form.entries()].map(([name, value]) => [name, typeof value])).toEqual([
      ['audio', 'object'],
      ['language', 'string'],
      ['courseId', 'string'],
      ['sessionId', 'string'],
    ]);
    expect(form.get('courseId')).toBe('course-1');
    expect(form.get('sessionId')).toBe('after');
  });

  it('never lets caller fields replace the audio, language or provider selection', async () => {
    await render({
      audio: 'not audio',
      language: 'fr',
      providerId: 'other-provider',
      apiKey: 'caller-key',
      previewProvider: 'saved',
      courseId: 'course-1',
    });
    const form = await recordAndUpload();
    expect([...form.keys()]).toEqual(['audio', 'language', 'courseId']);
    expect(form.getAll('audio')).toHaveLength(1);
    expect(form.get('audio')).toBeInstanceOf(File);
    expect(await (form.get('audio') as File).text()).toBe('voice');
    expect(form.get('language')).toBe('en');
    expect(warn).toHaveBeenCalledTimes(5);
    // Only field names are logged, never values.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('caller-key');
  });

  it('reserves every form field the transcription route reads', () => {
    const route = readFileSync(resolve(__dirname, '../../app/api/transcription/route.ts'), 'utf8');
    const read = [...route.matchAll(/formData\.get\('([^']+)'\)/g)].map((match) => match[1]);
    expect(read.length).toBeGreaterThan(0);
    expect(read.filter((name) => !TRANSCRIPTION_REQUEST_FIELDS.has(name))).toEqual([]);
  });
});

describe('a transcription that failed', () => {
  it.each([
    [{ errorCode: 'ASR_INPUT_TOO_LARGE', error: 'Audio exceeds 25 MB' }, 'voice.error.tooLarge'],
    [{ error: 'Transcription failed' }, 'voice.error.failed'],
  ])('is told in the language of the user: %o', async (refusal, sentence) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(refusal, { status: 500 }));
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(sentence));
  });
});
