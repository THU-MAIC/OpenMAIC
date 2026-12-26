// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAudioRecorder } from '@/lib/hooks/use-audio-recorder';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

const capabilities = vi.hoisted(() => vi.fn());
vi.mock('@/lib/model-settings/capabilities', () => ({ loadModelCapabilities: capabilities }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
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

/** Records once and returns the body posted to the transcription operation. */
async function recordAndUpload() {
  await act(async () => recorder.startRecording());
  await act(async () => recorder.stopRecording());
  await vi.waitFor(() => expect(onTranscription).toHaveBeenCalledWith('hello'));
  return sentBody();
}
const sentBody = () => JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));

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
    vi.fn(async () => Response.json({ text: 'hello' })),
  );
  onTranscription.mockClear();
  onError.mockClear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

describe('the transcription request', () => {
  it('forwards an actual server call identifier without inventing one for ordinary transcripts', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ text: 'hello', callId: 'server-call' }));
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() =>
      expect(onTranscription).toHaveBeenCalledWith('hello', { callId: 'server-call' }),
    );
  });

  it('sends caller fields as metadata, using the value current at upload', async () => {
    await render({ courseId: 'course-1', sessionId: 'before' });
    await act(async () => recorder.startRecording());
    // The caller's context changes while the learner is still speaking.
    await render({ courseId: 'course-1', sessionId: 'after' });
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onTranscription).toHaveBeenCalledWith('hello'));
    expect(sentBody().metadata).toEqual({ courseId: 'course-1', sessionId: 'after' });
  });

  it('never lets caller fields replace the audio, language or provider selection', async () => {
    const fields = {
      audio: 'not audio',
      language: 'fr',
      preview: 'saved',
      courseId: 'course-1',
    };
    await render(fields);
    expect(await recordAndUpload()).toEqual({
      audio: btoa('voice'),
      mimeType: 'audio/webm',
      fileName: 'recording.webm',
      language: 'en',
      metadata: fields,
    });
  });

  it('still transcribes when a field is over the limits', async () => {
    await render({ courseId: 'course-1', note: 'x'.repeat(257) });
    expect((await recordAndUpload()).metadata).toEqual({ courseId: 'course-1' });
  });

  it('sends the recording as base64 with its type, name and language', async () => {
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onTranscription).toHaveBeenCalledWith('hello'));
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('/api/v1/transcriptions');
    expect(JSON.parse(String(init?.body))).toEqual({
      audio: btoa('voice'),
      mimeType: 'audio/webm',
      fileName: 'recording.webm',
      language: 'en',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('a transcription that failed', () => {
  it.each([
    ['ASR_INPUT_TOO_LARGE', 'voice.error.tooLarge'],
    ['TRANSCRIPTION_FAILED', 'voice.error.failed'],
  ])('is told in the language of the user: %s', async (code, sentence) => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ error: { code, message: 'internal' } }, { status: 500 }),
    );
    await render();
    await act(async () => recorder.startRecording());
    await act(async () => recorder.stopRecording());
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(sentence));
  });
});
