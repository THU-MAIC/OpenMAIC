// @vitest-environment jsdom

import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Narrated, useNarration } from '@/components/scene-renderers/pbl/v3/use-narration';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { EffectiveTarget } from '@/lib/model-settings/capabilities';
import type { TTSSelection } from '@/lib/audio/tts-selection';
import type { UseBrowserTTSOptions } from '@/lib/hooks/use-browser-tts';

const mocks = vi.hoisted(() => ({
  settings: {
    ttsProvidersConfig: {
      'openai-tts': { enabled: true, apiKey: 'test-key', baseUrl: '', modelId: 'tts-1' },
      'browser-native-tts': { enabled: true, apiKey: '', baseUrl: '' },
      'qwen-tts': { enabled: true, apiKey: 'test-key', baseUrl: '' },
    },
    ttsProviderId: 'openai-tts' as const,
    ttsVoice: 'alloy',
    ttsSpeed: 1,
    ttsMuted: false,
    ttsVolume: 0.7,
    playbackSpeed: 1,
    agentVoiceOverrides: {},
  },
  capabilities: vi.fn(() => ({ tts: null })),
  accountVoices: vi.fn(() => ({ unverifiedProviderId: undefined })),
  browserOptions: {} as UseBrowserTTSOptions,
  speak: vi.fn<(text: string, voice?: string) => Promise<boolean>>(),
  pause: vi.fn(),
  resume: vi.fn(),
  cancel: vi.fn(),
  voiceOptions: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('@/lib/store/settings', () => ({
  useSettingsStore: (selector: (state: typeof mocks.settings) => unknown) =>
    selector(mocks.settings),
}));
// The providers the voices may come from. The workspace's tts slot names one;
// the queue logic under test is the same for any set, so these tests offer
// several (a browser and two server providers) to exercise the ordering.
const defaultSelection = {
  providerId: mocks.settings.ttsProviderId,
  voice: mocks.settings.ttsVoice,
  speed: 1,
  providersConfig: mocks.settings.ttsProvidersConfig,
};
let selection: TTSSelection = defaultSelection;
vi.mock('@/lib/model-settings/use-model-settings', () => ({
  useModelCapabilities: mocks.capabilities,
}));
vi.mock('@/lib/audio/use-tts-selection', () => ({
  useTTSSelection: () => selection,
}));
vi.mock('@/lib/audio/use-account-voices', () => ({
  useAccountVoices: mocks.accountVoices,
}));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en', t: (key: string) => key }),
}));
vi.mock('@/lib/audio/voxcpm-voices', () => ({
  useAllVoiceProfiles: () => ({ profiles: [] }),
}));
vi.mock('@/lib/audio/agent-voice', () => ({
  resolveAgentVoiceOptions: mocks.voiceOptions,
}));
vi.mock('sonner', () => ({ toast: { warning: mocks.warning } }));
vi.mock('@/lib/hooks/use-browser-tts', () => ({
  useBrowserTTS: (options: UseBrowserTTSOptions) => {
    mocks.browserOptions = options;
    return {
      speak: mocks.speak,
      pause: mocks.pause,
      resume: mocks.resume,
      cancel: mocks.cancel,
    };
  },
}));

import { pblNarrators } from '@/lib/pbl/v3/personas';
import { useDiscussionTTS } from '@/lib/hooks/use-discussion-tts';
import { clearUnavailableVoiceBindingsForTests } from '@/lib/audio/unavailable-voice-bindings';
import {
  getDiscussionAudioElement,
  resetDiscussionAudioElementForTests,
} from '@/lib/audio/discussion-audio';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeAudio extends EventTarget {
  static instances: FakeAudio[] = [];
  playbackRate = 1;
  defaultPlaybackRate = 1;
  volume = 1;
  paused = true;
  /** Mirrors a real media element, where `onended`/`onerror` fire on the event. */
  onended: ((event?: Event) => void) | null = null;
  onerror: ((event?: Event) => void) | null = null;
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  private srcAttribute: string | null = null;

  constructor(src?: string) {
    super();
    if (src !== undefined) this.srcAttribute = src;
    FakeAudio.instances.push(this);
  }

  /**
   * `src` behaves like the real property: with no source attribute it reads as
   * ''. Assigning one reloads the element, which resets `playbackRate` to
   * `defaultPlaybackRate` — the reason the hook re-applies speed per line.
   */
  get src(): string {
    return this.srcAttribute ?? '';
  }

  set src(value: string) {
    this.srcAttribute = value;
    this.playbackRate = this.defaultPlaybackRate;
  }

  /** Mirrors removeAttribute('src'): the element is left with no source. */
  removeAttribute(name: string): void {
    if (name === 'src') this.srcAttribute = null;
  }

  /** Mirrors load(); the stub has nothing to fetch. */
  load = vi.fn(() => {
    this.paused = true;
  });

  override dispatchEvent(event: Event): boolean {
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`];
    if (typeof handler === 'function') (handler as (event: Event) => void).call(this, event);
    return super.dispatchEvent(event);
  }

  end() {
    this.paused = true;
    this.dispatchEvent(new Event('ended'));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const teacher = {
  id: 'teacher',
  role: 'teacher',
  voiceConfig: { providerId: 'openai-tts', modelId: 'tts-1', voiceId: 'alloy' },
} as AgentConfig;

let root: Root;
let hook: ReturnType<typeof useDiscussionTTS>;
let enabled: boolean;
let resumableNarration: boolean;
let agents: AgentConfig[];
const stateChange = vi.fn();
const playbackEvent = vi.fn();
const diagnostic = vi.fn();
const requests: Array<{
  body: Record<string, unknown>;
  /** The part a sentence of `seal` belongs to. */
  line?: string;
  signal: AbortSignal;
  response: ReturnType<typeof deferred<Response>>;
}> = [];

let requestMetadata: Parameters<typeof useDiscussionTTS>[0]['requestMetadata'];
function Probe() {
  const result = useDiscussionTTS({
    enabled,
    agents,
    requestMetadata,
    onAudioStateChange: stateChange,
    onPlaybackEvent: playbackEvent,
    onPlayDiagnostic: diagnostic,
    resumableNarration,
  });
  useEffect(() => {
    hook = result;
  });
  return null;
}

async function seal(partId: string, agentId = 'teacher') {
  await act(async () =>
    hook.handleSegmentSealed('message', partId, `Sentence ${partId}.`, agentId),
  );
}

async function respond(index: number, body = { audio: btoa(`audio-${index}`), format: 'mp3' }) {
  await act(async () => requests[index].response.resolve(Response.json(body)));
}

async function rejectVoice(index: number) {
  await act(async () =>
    requests[index].response.resolve(
      Response.json(
        { error: { code: 'TTS_VOICE_UNAVAILABLE', message: 'Refused' } },
        { status: 404 },
      ),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resumableNarration = false;
  clearUnavailableVoiceBindingsForTests();
  resetDiscussionAudioElementForTests();
  mocks.voiceOptions.mockResolvedValue(undefined);
  mocks.speak.mockResolvedValue(true);
  mocks.settings.ttsMuted = false;
  mocks.settings.ttsSpeed = 1;
  mocks.settings.ttsVolume = 0.7;
  mocks.settings.playbackSpeed = 1;
  mocks.settings.agentVoiceOverrides = {};
  selection = defaultSelection;
  requestMetadata = undefined;
  requests.length = 0;
  FakeAudio.instances = [];
  enabled = true;
  agents = [teacher];
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      const response = deferred<Response>();
      const body = JSON.parse(init.body as string);
      requests.push({
        body,
        line: /^Sentence (\S+)\.$/.exec(body.text)?.[1],
        signal: init.signal as AbortSignal,
        response,
      });
      return response.promise;
    }),
  );
  root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Probe)));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('speech lifecycle observer', () => {
  it('snapshots host metadata for synthesis without changing provider options', async () => {
    mocks.voiceOptions.mockResolvedValue({ prompt: 'calm' });
    requestMetadata = ({ messageId, partId }) => ({ messageId, partId, turnId: 'turn' });
    act(() => root.render(createElement(Probe)));
    await seal('part-1');
    expect(fetch).toHaveBeenCalledWith('/api/v1/speech', expect.anything());
    expect(requests[0].body).toEqual({
      text: 'Sentence part-1.',
      voice: 'alloy',
      speed: 1,
      providerOptions: { prompt: 'calm' },
      metadata: { messageId: 'message', partId: 'part-1', turnId: 'turn' },
    });
    await respond(0);
  });
  it('isolates throwing request observers from synthesis', async () => {
    requestMetadata = () => {
      throw new Error('observer unavailable');
    };
    act(() => root.render(createElement(Probe)));
    await seal('part-1');
    expect(requests).toHaveLength(1);
    expect(requests[0].body.metadata).toBeUndefined();
    await respond(0);
  });
  it('speaks the line when host metadata is over the limits', async () => {
    requestMetadata = ({ partId }) => ({ partId, note: 'x'.repeat(257) });
    act(() => root.render(createElement(Probe)));
    await seal('part-1');
    expect(requests[0].body.metadata).toEqual({ partId: 'part-1' });
    await respond(0);
    expect(playbackEvent).toHaveBeenCalled();
  });

  it.each([
    ['NotAllowedError', 'play', 'not_allowed'],
    ['AbortError', 'play', 'abort'],
    ['NotSupportedError', 'media', 'not_supported'],
    ['private detail', 'play', 'other'],
  ])(
    'classifies %s without holding an ordinary line or retrying it',
    async (name, errorCode, failureReason) => {
      const audio = getDiscussionAudioElement();
      vi.mocked(audio.play).mockRejectedValueOnce(new DOMException('sensitive text', name));
      await seal('A');
      await seal('B');
      await respond(0);
      const attempt = { sequence: 1, trigger: 'auto' };
      expect(diagnostic).toHaveBeenCalledWith({
        kind: 'attempt',
        messageId: 'message',
        partId: 'A',
        attempt,
      });
      expect(playbackEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          state: 'failed',
          partId: 'A',
          errorCode,
          failureReason,
          attempt,
        }),
      );
      expect(JSON.stringify(playbackEvent.mock.calls)).not.toMatch(/sensitive text|private detail/);
      expect(hook.failedNarration).toBeNull();
      act(() => hook.retryNarration());
      expect(audio.play).toHaveBeenCalledOnce();
      expect(requests.map((r) => r.line)).toEqual(['A', 'B']);
      await respond(1);
      expect(diagnostic).toHaveBeenLastCalledWith(
        expect.objectContaining({ partId: 'B', attempt }),
      );
      expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
    },
  );

  it('isolates observer failures and distinguishes an element error from a rejected play', async () => {
    diagnostic.mockImplementationOnce(() => {
      throw new Error('observer');
    });
    await seal('A');
    await respond(0);
    await act(async () => FakeAudio.instances[0].dispatchEvent(new Event('error')));
    expect(playbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'failed',
        errorCode: 'media',
        failureReason: 'element_error',
      }),
    );
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });

  it('does not infer replacement when a media error settles the line before play rejects', async () => {
    const pending = deferred<void>();
    vi.mocked(getDiscussionAudioElement().play).mockReturnValueOnce(pending.promise);
    await seal('A');
    await respond(0);
    await act(async () => FakeAudio.instances[0].dispatchEvent(new Event('error')));
    const calls = playbackEvent.mock.calls.length;
    expect(playbackEvent.mock.calls.filter(([event]) => event.failureReason)).toEqual([
      [
        expect.objectContaining({
          state: 'failed',
          errorCode: 'media',
          failureReason: 'element_error',
        }),
      ],
    ]);

    await act(async () => pending.reject(new DOMException('', 'NotSupportedError')));
    expect(diagnostic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'stale',
        partId: 'A',
        reason: 'not_supported',
        cause: 'unknown',
      }),
    );
    expect(playbackEvent).toHaveBeenCalledTimes(calls);
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });

  it('reports only a stale diagnostic after a scene switch, even with a new source', async () => {
    const pending = deferred<void>();
    vi.mocked(getDiscussionAudioElement().play).mockReturnValueOnce(pending.promise);
    await seal('A');
    await respond(0);
    act(() => hook.cleanup('scene_switch'));
    expect(playbackEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'cancelled', cancelSource: 'scene_switch' }),
    );
    await seal('B');
    await respond(1);
    const calls = playbackEvent.mock.calls.length;
    await act(async () => pending.reject(new DOMException('', 'AbortError')));
    expect(diagnostic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'stale',
        partId: 'A',
        reason: 'abort',
        cause: 'scene_switch',
      }),
    );
    expect(playbackEvent).toHaveBeenCalledTimes(calls);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
  });

  it('observes queued, actual start and end with segment identity', async () => {
    await seal('A');
    expect(playbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'message', partId: 'A', state: 'queued' }),
    );
    await respond(0);
    expect(playbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'started', audible: true }),
    );
    await act(async () => FakeAudio.instances[0].dispatchEvent(new Event('ended')));
    expect(playbackEvent).toHaveBeenCalledWith(expect.objectContaining({ state: 'ended' }));
  });

  it('does not allow observer failures to stop speech', async () => {
    playbackEvent.mockImplementation(() => {
      throw new Error('observer failed');
    });
    await seal('A');
    await respond(0);
    expect(FakeAudio.instances[0].play).toHaveBeenCalled();
    playbackEvent.mockReset();
  });

  it('observes a muted segment without queuing synthesis', async () => {
    mocks.settings.ttsMuted = true;
    act(() => root.render(createElement(Probe)));
    await seal('A');
    expect(playbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'muted', audible: false }),
    );
    expect(requests).toHaveLength(0);
  });
});

describe('four-stage reading and audio delivery', () => {
  let reader: ReturnType<typeof useNarration>;
  const sessionId = 'pbl-role-mentor';
  const host = { sessionId, inputSeq: 3 };
  const answer: LearningConversationEntry = {
    id: sessionId + ':turn-3',
    inputId: 3,
    speaker: 'mentor',
    status: 'running',
    parts: [{ kind: 'text', id: 'start', text: 'Look at the first part.' }],
  };
  const onTold = vi.fn<NonNullable<Parameters<typeof useNarration>[2]['onTold']>>();
  const onBoard = vi.fn();
  const onPoint = vi.fn();
  function ReadingControls({ value }: { value: ReturnType<typeof useNarration> }) {
    useEffect(() => {
      reader = value;
    });
    return null;
  }
  type ReadingProps = Parameters<typeof Narrated>[0];
  function show(
    conversation: LearningConversationEntry[],
    options: Partial<Pick<ReadingProps, 'turnRef' | 'speechEnabled' | 'stageKey' | 'files'>> = {},
  ) {
    const props: ReadingProps = {
      conversation,
      stageKey: 'opening',
      journey: 'four-stage',
      onTold,
      onBoard,
      onPoint,
      children: (value) => createElement(ReadingControls, { value }),
      ...options,
    };
    return act(async () => root.render(createElement(Narrated, props)));
  }
  const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const progress = () => onTold.mock.lastCall?.[0];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([true, false])(
    'pauses before the first frame and reads a completed answer on resume (voice enabled=%s)',
    async (speech) => {
      mocks.accountVoices.mockClear();
      await show([], { turnRef: host, speechEnabled: speech });
      if (!speech) {
        expect(mocks.capabilities).not.toHaveBeenCalled();
        expect(mocks.accountVoices).not.toHaveBeenCalled();
      }
      expect(reader.canPause).toBe(true);
      await act(async () => reader.togglePause());
      const done = { ...answer, status: 'succeeded' as const };
      await show([done], { speechEnabled: speech });
      await tick(5000);
      expect(reader.paused).toBe(true);
      expect(progress()?.cursor).toMatchObject({ replyId: answer.id, partId: null });
      expect(requests).toHaveLength(0);
      await act(async () => reader.togglePause());
      await tick(180);
      expect(progress()?.cursor?.offset).toBe(6);
      expect(requests.length).toBe(speech ? 1 : 0);
      await tick(3000);
      expect(reader.playing).toBe(false);
      expect(progress()).toBeNull();
      // The server clip has not even arrived. Reading reached the end independently.
      expect(reader.canPause).toBe(speech);
    },
  );

  it.each([true, false])(
    'retains a pre-frame pause on failure only when there is saved text (partial=%s)',
    async (partial) => {
      await show([], { turnRef: host });
      await act(async () => reader.togglePause());
      await show([{ ...answer, status: 'failed', parts: partial ? answer.parts : [] }]);
      await tick(3000);
      expect(reader.paused).toBe(partial);
      expect(requests).toHaveLength(0);
      if (partial) {
        expect(progress()?.cursor).toMatchObject({ replyId: answer.id, partId: null });
        await act(async () => reader.togglePause());
        await tick(3000);
        expect(requests.map(({ body }) => body.text)).toEqual(['Look at the first part.']);
        expect(reader.playing).toBe(false);
      }
    },
  );

  it('retires ordinary unpaused failures and leaves their saved history quiet', async () => {
    await show([answer], { turnRef: host });
    await tick(120);
    expect(requests).toHaveLength(1);
    const failed = { ...answer, status: 'failed' as const };
    await show([failed]);
    await tick(3000);
    expect(reader.playing).toBe(false);
    expect(reader.canPause).toBe(false);
    expect(requests[0].signal.aborted).toBe(true);
    await show([]);
    await show([failed]);
    await tick(3000);
    expect(progress()).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('holds a completed retry at its saved cursor while its HTTP receipt is pending', async () => {
    const failed: LearningConversationEntry = {
      ...answer,
      status: 'failed',
      parts: [
        ...answer.parts,
        {
          kind: 'tool',
          id: 'old-board',
          action: 'board',
          status: 'succeeded',
          display: { op: 'open' },
        },
        {
          kind: 'tool',
          id: 'old-point',
          action: 'board',
          status: 'succeeded',
          display: { op: 'point', target: { path: 'main.py', line: 1, pointer: 'laser' } },
        },
      ],
    };
    await show([failed]);
    let accept!: (accepted: boolean) => void;
    await act(async () => {
      accept = reader.beginRetry('retry-this');
    });
    await show([failed], { turnRef: { ...host, inputSeq: 8 } });
    await act(async () => reader.togglePause());
    const cursor = { replyId: answer.id, partId: 'start', offset: 4 };
    const finished: LearningConversationEntry = {
      ...answer,
      status: 'succeeded',
      retryCommandId: 'retry-this',
      continuationStart: failed.parts.length,
      displayCursor: cursor,
      parts: [...failed.parts, { kind: 'text', id: 'next', text: 'Then compare.' }],
    };
    await show([finished]);
    expect(reader.paused).toBe(true);
    expect(progress()?.cursor).toEqual(cursor);
    await act(async () => accept(true));
    await tick(4000);
    expect(reader.paused).toBe(true);
    expect(progress()?.cursor).toEqual(cursor);
    expect(requests).toHaveLength(0);
    await act(async () => reader.togglePause());
    await tick(5000);
    expect(reader.playing).toBe(false);
    expect(requests[0].body.text).toBe('at the first part.');
    await respond(0);
    await act(async () => FakeAudio.instances[0].end());
    await tick(1000);
    expect(requests.map(({ body }) => body.text)).toEqual(['at the first part.', 'Then compare.']);
    expect(onBoard).not.toHaveBeenCalled();
    expect(onPoint.mock.calls.every(([target]) => target === null)).toBe(true);
  });

  it('does not admit mounted completed history from a simultaneous stale busy flag', async () => {
    const history = [{ ...answer, status: 'succeeded' as const }];
    await show(history, { turnRef: host });
    await show(history, { turnRef: { ...host } });
    await tick(4000);
    expect(progress()).toBeNull();
    expect(requests).toHaveLength(0);
    expect(reader.canPause).toBe(false);
  });

  it('keeps the visible prefix during pause while the host appends Markdown and finishes', async () => {
    const text = 'Here is the visible prefix.';
    await show([{ ...answer, parts: [{ kind: 'text', id: 'start', text, streaming: true }] }], {
      turnRef: host,
    });
    await tick(180);
    const before = progress()?.cursor;
    expect(before?.offset).toBe(6);
    await act(async () => reader.togglePause());
    await show([
      {
        ...answer,
        status: 'succeeded',
        parts: [
          {
            kind: 'text',
            id: 'start',
            text: text + ' See [the reference](#a-long-destination-for-the-short-label).',
          },
        ],
      },
    ]);
    await tick(3000);
    expect(progress()?.cursor).toEqual(before);
    expect(requests).toHaveLength(0);
    await act(async () => reader.togglePause());
    expect(progress()?.cursor).toEqual(before);
    await tick(6000);
    expect(progress()).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it.each([true, false])(
    'supersedes paused presentation and admits only the locally sent completed answer (matching=%s)',
    async (matching) => {
      await show([answer], { turnRef: host });
      await tick(120);
      expect(requests).toHaveLength(1);
      await act(async () => reader.togglePause());
      let settle!: (accepted: boolean) => void;
      await act(async () => {
        settle = reader.beginQuestion('my-question');
      });
      const user: LearningConversationEntry = {
        id: sessionId + ':user-9',
        inputId: 9,
        speaker: 'user',
        commandId: matching ? 'my-question' : 'other-question',
        parts: [],
      };
      const oldReply = { ...answer, status: 'succeeded' as const };
      const next: LearningConversationEntry = {
        ...answer,
        id: sessionId + ':turn-9',
        inputId: 9,
        status: 'succeeded',
        parts: [{ kind: 'text', id: 'next', text: 'A fresh answer.' }],
      };
      await show([oldReply, user, next]);
      expect(requests[0].signal.aborted).toBe(true);
      expect(reader.paused).toBe(false);
      await tick(400);
      expect(requests.length).toBe(matching ? 2 : 1);
      await respond(0);
      await act(async () => settle(true));
      await show([oldReply, user, next]);
      await tick(4000);
      expect(requests.length).toBe(matching ? 2 : 1);
      expect(FakeAudio.instances).toHaveLength(0);
    },
  );

  it('a rejected question leaves the original pause and voice available', async () => {
    await show([answer], { turnRef: host });
    await tick(120);
    const before = progress()?.cursor;
    await act(async () => reader.togglePause());
    let settle!: (accepted: boolean) => void;
    await act(async () => {
      settle = reader.beginQuestion('rejected');
    });
    await act(async () => settle(false));
    expect(reader.paused).toBe(true);
    expect(progress()?.cursor).toEqual(before);
    expect(requests[0].signal.aborted).toBe(false);
    await act(async () => reader.togglePause());
    await respond(0);
    expect(FakeAudio.instances[0].paused).toBe(false);
  });

  it('audio pause keeps reading and cannot release a paused presentation', async () => {
    await show([answer], { turnRef: host });
    await tick(90);
    await respond(0);
    await act(async () => reader.toggleAudioPause());
    const before = progress()?.cursor?.offset;
    await tick(180);
    expect(progress()?.cursor?.offset).toBeGreaterThan(before!);
    expect(FakeAudio.instances[0].paused).toBe(true);
    await act(async () => reader.togglePause());
    const frozen = progress()?.cursor;
    await act(async () => reader.toggleAudioPause());
    await tick(150);
    expect(progress()?.cursor).toEqual(frozen);
    expect(FakeAudio.instances[0].paused).toBe(true);
    await act(async () => reader.togglePause());
    await tick(150);
    expect(progress()?.cursor?.offset).toBeGreaterThan(frozen!.offset!);
    expect(FakeAudio.instances[0].paused).toBe(true);
    await act(async () => reader.toggleAudioPause());
    expect(FakeAudio.instances[0].paused).toBe(false);
  });

  it('a failed clip retried during presentation pause waits for the explicit resume', async () => {
    await show([answer], { turnRef: host });
    await tick(120);
    await act(async () => reader.togglePause());
    const frozen = progress()?.cursor;
    await act(async () =>
      requests[0].response.resolve(
        Response.json(
          { error: { code: 'GENERATION_FAILED', message: 'offline' } },
          { status: 503 },
        ),
      ),
    );
    expect(reader.failedNarration?.partId).toBe('start');
    await act(async () => reader.retryNarration());
    await tick(500);
    expect(requests).toHaveLength(1);
    expect(progress()?.cursor).toEqual(frozen);
    await act(async () => reader.togglePause());
    await tick(180);
    expect(requests).toHaveLength(2);
    expect(progress()?.cursor?.offset).toBeGreaterThan(frozen!.offset!);
  });

  it('changes reading speed in place while paused and resumes without replaying a clip', async () => {
    await show([answer], { turnRef: host });
    await tick(90);
    const frozen = progress()?.cursor?.offset;
    expect(frozen).toBe(3);
    await act(async () => reader.togglePause());
    mocks.settings.playbackSpeed = 2;
    await show([answer], { turnRef: host });
    await tick(90);
    expect(progress()?.cursor?.offset).toBe(frozen);
    await act(async () => reader.togglePause());
    await tick(90);
    expect(progress()?.cursor?.offset).toBe(9);
    expect(requests).toHaveLength(1);
  });

  it('does not reopen a discarded board action when the next input retires its reading buffer', async () => {
    const old = {
      ...answer,
      parts: [
        ...answer.parts,
        {
          kind: 'tool' as const,
          id: 'unused',
          action: 'board' as const,
          status: 'succeeded' as const,
          display: { op: 'open' as const },
        },
      ],
    };
    await show([old], { turnRef: host });
    await tick(90);
    await act(async () => reader.togglePause());
    await show([
      { ...old, status: 'succeeded' },
      { id: sessionId + ':user-9', speaker: 'user', inputId: 9, parts: [] },
    ]);
    await tick(4000);
    expect(onBoard).not.toHaveBeenCalled();
  });

  it('reads beyond an unresolved clip and keeps a failed last clip available after reading ends', async () => {
    await show([answer], { turnRef: host });
    await show([{ ...answer, status: 'succeeded' }]);
    await tick(4000);
    expect(reader.playing).toBe(false);
    await act(async () =>
      requests[0].response.resolve(
        Response.json(
          { error: { code: 'GENERATION_FAILED', message: 'offline' } },
          { status: 503 },
        ),
      ),
    );
    expect(reader.failedNarration?.partId).toBe('start');
    await act(async () => reader.retryNarration());
    expect(requests).toHaveLength(2);
    expect(requests[0].body.text).toBe(requests[1].body.text);
    await respond(1);
    expect(reader.audio).toBe('playing');
    expect(reader.retryingNarration).toBe(false);
    expect(progress()).toBeNull();
  });
  it('keeps a playing lesson through same-stage updates and discards old speech on stage change', async () => {
    const plan: LearningConversationEntry = {
      id: 'plan',
      inputId: 1,
      speaker: 'planner',
      status: 'running',
      parts: [
        {
          kind: 'text',
          id: 'details',
          text: ['A', 'B', 'C'].map((c) => c.repeat(105) + '!').join(''),
        },
      ],
    };
    const code: LearningConversationEntry = {
      id: 'code',
      inputId: 1,
      speaker: 'coder',
      status: 'running',
      parts: [
        { kind: 'text', id: 'details', text: '现在打开 `lib/curve.py`，调用 `plot_curve`。' },
      ],
    };
    await show([plan]);
    await tick(250);
    await respond(0);
    expect(requests).toHaveLength(2); // A second plan chunk is already being synthesized.
    const audio = FakeAudio.instances[0];
    const oldEnd = audio.onended;
    expect(reader.audio).toBe('playing');
    // An unrelated view update and even model completion leave the current line intact.
    await show([{ ...plan, status: 'succeeded' }]);
    expect(audio.paused).toBe(false);
    expect(requests[1].signal.aborted).toBe(false);

    await show([code], { stageKey: 'code-stage', files: ['lib/curve.py'] });
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe('');
    expect(requests[1].signal.aborted).toBe(true);
    await tick(250);
    expect(requests[2].body.text).toBe('现在打开 lib 目录下的 curve 点 py，调用 plot curve。');
    await respond(2);
    const currentSrc = audio.src;
    await respond(1); // An old transport ignores abort after the next role starts.
    await act(async () => oldEnd?.());
    expect(audio.src).toBe(currentSrc);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(reader.audio).toBe('playing');
    expect(reader.speaker).toBe('coder');

    // A remounted lesson opens completed history without issuing any synthesis.
    await act(async () => root.render(null));
    expect(audio.paused).toBe(true);
    await show([{ ...code, status: 'succeeded' }], { stageKey: 'code-stage' });
    await tick(250);
    expect(requests).toHaveLength(3);
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'expires a retry receipt when another attempt answers the same input (already speaking=%s)',
    async (speaking) => {
      await show([]);
      let acknowledge!: (accepted: boolean) => void;
      await act(async () => {
        acknowledge = reader.beginRetry('local');
      });
      await show([
        { ...answer, retryCommandId: 'local', status: speaking ? 'running' : 'succeeded' },
      ]);
      await tick(250);
      if (speaking) await respond(0);
      const other: LearningConversationEntry = {
        ...answer,
        id: sessionId + ':turn-25',
        retryCommandId: 'another-tab',
        status: 'succeeded',
        parts: [{ kind: 'text', id: 'other', text: 'Another reply.' }],
      };
      await show([other]);
      if (speaking) await act(async () => FakeAudio.instances[0].end());
      await act(async () => acknowledge(true));
      // Even the original completed snapshot cannot revive an expired receipt.
      await show([{ ...answer, retryCommandId: 'local', status: 'succeeded' }]);
      await tick(5000);
      expect(requests.map(({ body }) => body.text)).toEqual(
        speaking ? ['Look at the first part.'] : [],
      );
    },
  );
});

describe('resumable teaching narration', () => {
  const sentences = ['A', 'B', 'C'].map((letter) => letter.repeat(105) + '!');
  const ids = () =>
    requests.map(
      ({ body, line }) => line ?? `long:chunk-${sentences.indexOf(body.text as string) + 1}`,
    );
  beforeEach(() => {
    resumableNarration = true;
    act(() => root.render(createElement(Probe)));
  });

  it('reports segment completion only after its final narration chunk', async () => {
    await act(async () =>
      hook.handleSegmentSealed('message', 'long', sentences.join(''), 'teacher'),
    );
    const states = () => playbackEvent.mock.calls.map(([event]) => event.state);
    expect(states()).toEqual(['queued']);
    await respond(0);
    await respond(1);
    await act(async () => FakeAudio.instances[0].end());
    expect(states()).not.toContain('ended');
    await respond(2);
    await act(async () => FakeAudio.instances[0].end());
    expect(states()).not.toContain('ended');
    await act(async () => FakeAudio.instances[0].end());
    expect(states().filter((state) => state === 'ended')).toHaveLength(1);
    expect(playbackEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: 'message', partId: 'long', state: 'ended' }),
    );
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });

  it('holds one playhead through all chunks and retries a failed prefetch from the middle', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () =>
      hook.handleSegmentSealed('message', 'long', sentences.join(''), 'teacher'),
    );
    await seal('after');
    await respond(0);
    expect(ids()).toEqual(['long:chunk-1', 'long:chunk-2']);
    expect(requests.every(({ body }) => body.resumable === true)).toBe(true);
    await act(async () => requests[1].response.resolve(new Response(null, { status: 500 })));
    expect(hook.failedNarration).toBeNull(); // The first audio is still speaking.
    expect(hook.retryingNarration).toBeNull();
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.failedNarration).toEqual({
      messageId: 'message',
      partId: 'long',
      agentId: 'teacher',
      chunkIndex: 1,
      chunkCount: 3,
    });
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    expect(hook.shouldHold('message', 'long').holding).toBe(true);
    expect(hook.shouldHold('message', 'unrelated').holding).toBe(false);
    act(() => hook.pause());
    await act(async () => hook.resume());
    expect(requests).toHaveLength(2); // Ordinary Resume keeps the failed head.
    await act(async () => {
      hook.retryNarration();
      hook.retryNarration();
    });
    expect(hook.failedNarration).toBeNull();
    expect(hook.retryingNarration).toMatchObject({ partId: 'long', chunkIndex: 1 });
    expect(ids()).toEqual(['long:chunk-1', 'long:chunk-2', 'long:chunk-2']);
    await respond(2);
    expect(hook.retryingNarration).toBeNull(); // Actual playback of the retried chunk started.
    await respond(3);
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    await respond(4);
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
    expect(requests.map((r) => r.body.text)).toEqual([
      sentences[0],
      sentences[1],
      sentences[1],
      sentences[2],
      'Sentence after.',
    ]);
  });

  it('ends the retry indication on a repeat failure or when the turn is stopped mid-retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await seal('A');
    const fail = (index: number) =>
      act(async () => requests[index].response.resolve(new Response(null, { status: 500 })));
    await fail(0);
    await act(async () => hook.retryNarration());
    expect(hook.retryingNarration?.partId).toBe('A');
    await fail(1);
    expect(hook.retryingNarration).toBeNull();
    expect(hook.failedNarration?.partId).toBe('A');
    await act(async () => hook.retryNarration());
    act(() => hook.cleanup());
    await fail(2);
    expect(hook.retryingNarration).toBeNull();
    expect(hook.failedNarration).toBeNull();
  });

  it('replays a refused play on the same prepared element and regenerates an undecodable chunk', async () => {
    await seal('A');
    act(() => hook.pause());
    await respond(0);
    const audio = FakeAudio.instances[0];
    audio.play.mockRejectedValueOnce(new Error('NotAllowedError'));
    await act(async () => hook.resume());
    expect(hook.failedNarration?.partId).toBe('A');
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    const src = audio.src;
    await act(async () => hook.retryNarration());
    expect(audio.src).toBe(src);
    expect(requests).toHaveLength(1);
    await act(async () => audio.dispatchEvent(new Event('error')));
    expect(hook.failedNarration?.chunkIndex).toBe(0);
    act(() => hook.pause());
    await act(async () => hook.retryNarration());
    expect(requests).toHaveLength(1);
    await act(async () => hook.resume());
    await respond(1);
    await act(async () => audio.end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });

  it('requests fresh bytes if the browser rejects the audio format before playing', async () => {
    await seal('A');
    act(() => hook.pause());
    await respond(0);
    FakeAudio.instances[0].play.mockRejectedValueOnce(
      new DOMException('Bad audio', 'NotSupportedError'),
    );
    await act(async () => hook.resume());
    expect(hook.failedNarration?.partId).toBe('A');
    await act(async () => hook.retryNarration());
    expect(ids()).toEqual(['A', 'A']);
    await respond(1);
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });

  it.each(['mute', 'stop'])(
    'clears a failed head on %s without replaying it in a later turn',
    async (action) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await seal('A');
      await act(async () => requests[0].response.resolve(new Response(null, { status: 504 })));
      expect(hook.failedNarration?.partId).toBe('A');
      if (action === 'stop') act(() => hook.cleanup());
      else {
        mocks.settings.ttsMuted = true;
        enabled = false;
        act(() => root.render(createElement(Probe)));
        mocks.settings.ttsMuted = false;
        enabled = true;
        act(() => root.render(createElement(Probe)));
      }
      expect(hook.failedNarration).toBeNull();
      expect(hook.shouldHold().holding).toBe(false);
      await act(async () => hook.retryNarration());
      await seal('new');
      expect(ids()).toEqual(['A', 'new']);
    },
  );

  it('releases a failed teaching chunk at zero volume and starts only new speech when raised', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await seal('failed');
    await act(async () => requests[0].response.resolve(new Response(null, { status: 500 })));
    expect(hook.failedNarration?.partId).toBe('failed');

    mocks.settings.ttsVolume = 0;
    act(() => root.render(createElement(Probe)));
    expect(hook.failedNarration).toBeNull();
    expect(hook.shouldHold().holding).toBe(false);
    await act(async () => hook.retryNarration());
    await seal('silent');
    expect(ids()).toEqual(['failed']);

    mocks.settings.ttsVolume = 0.1;
    act(() => root.render(createElement(Probe)));
    await seal('new');
    expect(ids()).toEqual(['failed', 'new']);
  });

  it('keeps ordinary discussion audio playing at slider volume zero', async () => {
    resumableNarration = false;
    mocks.settings.ttsVolume = 0;
    act(() => root.render(createElement(Probe)));
    await seal('ordinary');
    await respond(0);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledOnce();
    expect(FakeAudio.instances[0].volume).toBe(0);
    expect(hook.shouldHold().holding).toBe(true);
  });

  it('ignores late generation and callbacks after cancelling a retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await seal('A');
    await act(async () => requests[0].response.resolve(new Response(null, { status: 500 })));
    await act(async () => hook.retryNarration());
    act(() => hook.cleanup());
    await seal('new');
    await respond(1);
    expect(FakeAudio.instances).toHaveLength(0);
    expect(hook.failedNarration).toBeNull();
    await respond(2);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledOnce();
  });

  it('holds an interrupted browser utterance until an explicit retry', async () => {
    agents = [
      { ...teacher, voiceConfig: { providerId: 'browser-native-tts', voiceId: 'browser-voice' } },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('A');
    await act(async () => mocks.browserOptions.onError?.('stalled'));
    expect(hook.failedNarration?.partId).toBe('A');
    await act(async () => mocks.browserOptions.onEnd?.());
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    await act(async () => hook.retryNarration());
    expect(mocks.speak).toHaveBeenCalledTimes(2);
    await act(async () => mocks.browserOptions.onEnd?.());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });
});

describe('PBL tutor voices', () => {
  const target: EffectiveTarget = {
    providerId: 'speech',
    registryId: 'openai-tts',
    providerSource: 'deployment',
    presetId: 'openai-tts',
    modelId: 'tts-1',
  };
  beforeEach(() => {
    agents = pblNarrators(undefined, target);
  });
  afterEach(() => {
    selection.providerId = mocks.settings.ttsProviderId;
    selection.voice = mocks.settings.ttsVoice;
  });

  it.each(['mentor', 'discussion', 'planner', 'coder'])(
    'synthesizes %s with the selected narrator voice even when browser speech is available',
    async (role) => {
      selection.voice = 'nova';
      act(() => root.render(createElement(Probe)));
      await seal('one', role);
      expect(requests.map((r) => r.body.voice)).toEqual(['nova']);
      expect(mocks.speak).not.toHaveBeenCalled();
    },
  );

  it.each([
    { journey: 'four-stage' as const, opening: 'nova' },
    { journey: undefined, opening: 'onyx' },
  ])('routes project voices during prefetch (journey=$journey)', async ({ journey, opening }) => {
    resumableNarration = journey === 'four-stage';
    agents = pblNarrators(
      {
        mentor: { providerId: 'openai-tts', voiceId: 'nova' },
        discussion: { providerId: 'openai-tts', voiceId: 'onyx' },
        planner: { providerId: 'openai-tts', voiceId: 'onyx' },
        coder: { providerId: 'openai-tts', modelId: 'tts-1', voiceId: 'echo' },
      },
      target,
      journey,
    );
    act(() => root.render(createElement(Probe)));
    await seal('intro', 'discussion');
    await seal('plan', 'planner');
    await seal('code', 'coder');
    await seal('recap', 'mentor');
    for (const [i, voice] of [opening, 'onyx', 'echo', 'nova'].entries()) {
      expect(requests[i].body.voice).toBe(voice);
      await respond(i);
      await act(() => FakeAudio.instances[0].end());
    }
    expect(requests).toHaveLength(4);
  });

  const mentor = { providerId: 'openai-tts', voiceId: 'nova' };
  const discussion = { providerId: 'openai-tts', voiceId: 'onyx' };
  it.each([
    { name: 'only mentor is configured', voices: { mentor }, expected: 'nova' },
    { name: 'only discussion is configured', voices: { discussion }, expected: 'onyx' },
    { name: 'neither is configured', voices: {}, expected: 'alloy' },
    {
      name: 'the preferred binding targets another model',
      voices: { mentor: { ...mentor, modelId: 'tts-1-hd' }, discussion },
      expected: 'alloy',
    },
  ])('uses one four-stage mentor voice when $name', async ({ voices, expected }) => {
    resumableNarration = true;
    agents = pblNarrators(voices, target, 'four-stage');
    act(() => root.render(createElement(Probe)));
    await seal('opening', 'discussion');
    await respond(0);
    await seal('recap', 'mentor');
    await act(async () => FakeAudio.instances[0].end());
    expect(requests.map((r) => r.body.voice)).toEqual([expected, expected]);
  });

  it.each([
    {},
    { coder: { providerId: 'openai-tts', modelId: 'tts-1-hd', voiceId: 'echo' } },
    { coder: { providerId: 'not-installed', voiceId: 'another-voice' } },
    { coder: { providerId: 'doubao-tts', voiceId: 'another-voice' } },
  ])('falls back to the platform voice for an unbound or unavailable role', async (voices) => {
    agents = pblNarrators(voices, target);
    act(() => root.render(createElement(Probe)));
    await seal('code', 'coder');
    expect(requests.map((r) => r.body.voice)).toEqual(['alloy']);
  });

  it('retries a refused voice once and prefetches queued roles with their available voices', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const providerId = 'doubao-tts';
    const unavailable = { providerId, voiceId: 'retired' };
    selection = {
      providerId,
      voice: 'host-narrator',
      speed: 1,
      providersConfig: {
        [providerId]: { enabled: true, isServerConfigured: true, apiKey: '', baseUrl: '' },
      },
    };
    agents = pblNarrators(
      {
        planner: unavailable,
        discussion: unavailable,
        coder: { providerId, voiceId: 'builder' },
      },
      { ...target, registryId: providerId, modelId: 'seed-tts-2.0' },
    );
    act(() => root.render(createElement(Probe)));
    await seal('A', 'planner');
    await seal('B', 'discussion');
    await seal('C', 'coder');
    await rejectVoice(0);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    await respond(1); // B starts its lookahead after A's fallback is ready.
    expect(requests[2].body.voice).toBe('host-narrator');
    await respond(2);
    await act(async () => FakeAudio.instances[0].end());
    await respond(3);
    await act(async () => FakeAudio.instances[0].end());
    await seal('D', 'planner'); // A newly sealed line uses the same remembered refusal.
    await respond(4);
    await act(async () => FakeAudio.instances[0].end());
    await act(async () => FakeAudio.instances[0].end());
    expect(requests.map((r) => [r.line, r.body.voice])).toEqual([
      ['A', 'retired'],
      ['A', 'host-narrator'],
      ['B', 'host-narrator'],
      ['C', 'builder'],
      ['D', 'host-narrator'],
    ]);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(4);
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 4 });
  });

  it('honors the host voice catalogue and the native provider default model', () => {
    const voiceConfig = { providerId: 'doubao-tts', modelId: 'seed-tts-2.0', voiceId: 'speaker' };
    const host = {
      ...target,
      registryId: 'doubao-tts',
      modelId: undefined,
      voices: [{ id: 'speaker', name: 'Speaker' }],
    };
    const roles = { mentor: voiceConfig };
    expect(pblNarrators(roles, host)[0].voiceConfig).toEqual(voiceConfig);
    expect(
      pblNarrators(roles, { ...host, voices: [{ id: 'other', name: 'Other' }] })[0].voiceConfig,
    ).toBeUndefined();
    expect(pblNarrators(roles, null)[0].voiceConfig).toBeUndefined();
  });

  it('uses browser speech when the platform selects it', async () => {
    selection.providerId = 'browser-native-tts';
    selection.voice = 'selected-browser-voice';
    act(() => root.render(createElement(Probe)));
    await seal('one', 'planner');
    expect(mocks.speak).toHaveBeenCalledWith('Sentence one.', 'selected-browser-voice');
    expect(requests).toHaveLength(0);
  });
});

describe('discussion TTS synthesis lookahead', () => {
  const registeredVoice = 'openmaic-a6d84a34-0503-45d1-9da7-845f0e83f2df';
  const studentVoice = 'openmaic-16f1b811-866f-447e-8c21-06a09aca6250';

  function selectVoices(narrator: string) {
    const providerId = 'minimax-tts';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    selection = {
      providerId,
      voice: narrator,
      speed: 1,
      accountScope: 'owner',
      providersConfig: {
        [providerId]: { enabled: true, isServerConfigured: true, apiKey: '', baseUrl: '' },
      },
    };
    agents = [
      { ...teacher, voiceConfig: { providerId, voiceId: narrator } },
      {
        ...teacher,
        id: 'student',
        role: 'student',
        voiceConfig: { providerId, voiceId: studentVoice },
      },
    ];
    act(() => root.render(createElement(Probe)));
  }

  it('keeps separate teacher and student voices after a change of provider', async () => {
    const voices = ['default', 'narrator', 'student'].map((id) => ({ id, name: id }));
    selection = {
      providerId: 'openai-tts',
      voice: 'default',
      speed: 1,
      providersConfig: {
        'openai-tts': { enabled: true, isServerConfigured: true, apiKey: '', baseUrl: '', voices },
      },
    };
    agents = [
      { ...teacher, voiceConfig: { providerId: 'previous', voiceId: 'narrator' } },
      {
        ...teacher,
        id: 'student',
        role: 'student',
        voiceConfig: { providerId: 'previous', voiceId: 'student' },
      },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('first', teacher.id);
    await respond(0);
    await act(async () => FakeAudio.instances[0].end());
    await seal('second', 'student');
    expect(requests.map((r) => r.body.voice)).toEqual(['narrator', 'student']);
  });

  it('attributes a queued line to the account that actually synthesized it', async () => {
    selectVoices('female-yujie');
    act(() => hook.pause());
    await seal('queued', 'student');
    expect(requests).toHaveLength(0);
    selection = { ...selection, accountScope: 'guest' };
    act(() => root.render(createElement(Probe)));
    await act(async () => hook.resume());
    expect(requests[0].body.voice).toBe(studentVoice);
    await rejectVoice(0);
    expect(requests[1].body.voice).toBe('female-yujie');
    await respond(1);
    await act(async () => FakeAudio.instances.at(-1)!.end());
    selection = { ...selection, accountScope: 'owner' };
    act(() => root.render(createElement(Probe)));
    await seal('next', 'student');
    expect(requests[2].body.voice).toBe(studentVoice);
  });

  it.each([false, true])(
    'rechecks paused retries under the new account (also refused: %s)',
    async (refused) => {
      selectVoices('female-yujie');
      await seal('first', 'student');
      act(() => hook.pause());
      await rejectVoice(0);
      expect(mocks.warning).not.toHaveBeenCalled();
      await seal('second', 'student');
      expect(requests).toHaveLength(1);
      selection = { ...selection, accountScope: 'different-account' };
      act(() => root.render(createElement(Probe)));
      await act(async () => hook.resume());
      expect(requests[1].body.voice).toBe(studentVoice);
      if (refused) await rejectVoice(1);
      const firstSuccess = refused ? 2 : 1;
      const expectedVoice = refused ? 'female-yujie' : studentVoice;
      expect(requests[firstSuccess]).toMatchObject({
        line: 'first',
        body: { voice: expectedVoice },
      });
      await respond(firstSuccess);
      expect(requests[firstSuccess + 1]).toMatchObject({
        line: 'second',
        body: { voice: expectedVoice },
      });
      await respond(firstSuccess + 1);
      await act(async () => FakeAudio.instances[0].end());
      await act(async () => FakeAudio.instances[0].end());
      expect(mocks.warning).toHaveBeenCalledTimes(refused ? 1 : 0);
      expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
    },
  );

  it('retries the original on the active account when the previous account rejects its fallback late', async () => {
    selectVoices('female-yujie');
    await seal('first', 'student');
    await rejectVoice(0);
    expect(requests[1].body.voice).toBe('female-yujie');
    selection = { ...selection, accountScope: 'different-account' };
    act(() => root.render(createElement(Probe)));
    await rejectVoice(1);
    expect(requests[2]).toMatchObject({ line: 'first', body: { voice: studentVoice } });
    await respond(2);
    await act(async () => FakeAudio.instances[0].end());
    expect(FakeAudio.instances[0].play).toHaveBeenCalledOnce();
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 1 });
  });

  it('advances after the fallback is also refused and still voices the next valid role', async () => {
    selectVoices('female-yujie');
    agents = [
      ...agents,
      {
        ...teacher,
        id: 'other',
        voiceConfig: { providerId: 'minimax-tts', voiceId: 'presenter_male' },
      },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('broken', 'student');
    await seal('healthy', 'other');
    await rejectVoice(0);
    await rejectVoice(1);
    expect(requests.map((r) => [r.line, r.body.voice])).toEqual([
      ['broken', studentVoice],
      ['broken', 'female-yujie'],
      ['healthy', 'presenter_male'],
    ]);
    await respond(2);
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
  });

  it('skips the rejected narrator when a student also needs a fallback', async () => {
    selectVoices(registeredVoice);
    await seal('teacher-line', 'teacher');
    await rejectVoice(0);
    expect(requests[1].body.voice).toBe('female-yujie');
    await respond(1);
    await act(async () => FakeAudio.instances.at(-1)!.end());
    await seal('student-line', 'student');
    expect(requests[2].body.voice).toBe(studentVoice);
    await rejectVoice(2);
    expect(requests[3].body.voice).toBe('female-yujie');
    await respond(3);
    await act(async () => FakeAudio.instances.at(-1)!.end());
    await seal('next', 'student');
    expect(requests[4].body.voice).toBe('female-yujie');
  });

  it.each([
    [registeredVoice, registeredVoice],
    ['openmaic-not-a-registered-id', 'female-yujie'],
  ])('resolves a student roster voice %s without a browser profile', async (voiceId, expected) => {
    const providerId = 'minimax-tts';
    selection = {
      providerId,
      voice: 'female-yujie',
      speed: 1,
      providersConfig: {
        [providerId]: { enabled: true, isServerConfigured: true, apiKey: '', baseUrl: '' },
      },
    };
    agents = [{ ...teacher, id: 'student', role: 'student', voiceConfig: { providerId, voiceId } }];
    // A local override from a different account is absent from this browser's list.
    mocks.settings.agentVoiceOverrides = {
      student: { providerId, voiceId: 'openmaic-16f1b811-866f-447e-8c21-06a09aca6250' },
    };
    act(() => root.render(createElement(Probe)));
    await seal('line', 'student');
    expect(requests[0].body.voice).toBe(expected);
  });

  it('retries the same line on a preset and remembers the refusal only for that account', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const providerId = 'minimax-tts';
    selection = {
      providerId,
      voice: registeredVoice,
      accountScope: 'first-account',
      speed: 1,
      providersConfig: {
        [providerId]: {
          enabled: true,
          isServerConfigured: true,
          apiKey: '',
          baseUrl: '',
          voices: [
            { id: registeredVoice, name: 'Original narrator' },
            { id: 'female-yujie', name: 'Preset' },
          ],
        },
      },
    };
    agents = [
      {
        ...teacher,
        id: 'student',
        role: 'student',
        voiceConfig: { providerId, voiceId: registeredVoice },
      },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('first', 'student');
    expect(requests[0].body.voice).toBe(registeredVoice);
    await act(async () =>
      requests[0].response.resolve(
        Response.json(
          { error: { code: 'TTS_VOICE_UNAVAILABLE', message: 'Refused' } },
          { status: 404 },
        ),
      ),
    );
    expect(requests.map((r) => [r.line, r.body.voice])).toEqual([
      ['first', registeredVoice],
      ['first', 'female-yujie'],
    ]);
    await respond(1);
    await act(async () => FakeAudio.instances.at(-1)!.end());
    await seal('second', 'student');
    expect(requests[2].body.voice).toBe('female-yujie');
    await respond(2);
    await act(async () => FakeAudio.instances.at(-1)!.end());
    selection = { ...selection, accountScope: 'second-account' };
    act(() => root.render(createElement(Probe)));
    await seal('third', 'student');
    expect(requests[3].body.voice).toBe(registeredVoice);
  });

  it('requests B during A playback and consumes the prepared result exactly once', async () => {
    await seal('A');
    await seal('B');
    expect(requests.map((r) => r.line)).toEqual(['A']);
    await respond(0);

    expect(FakeAudio.instances[0].paused).toBe(false);
    expect(requests.map((r) => r.line)).toEqual(['A', 'B']);
    await respond(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'playing');

    await act(async () => FakeAudio.instances[0].end());
    expect(requests).toHaveLength(2);
    // One element is reused: the second line shows up as a new src on it.
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toContain(btoa('audio-1'));
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(2);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
  });

  it('limits lookahead to one queued segment, including text arriving during playback', async () => {
    await seal('A');
    await respond(0);
    await seal('B');
    await seal('C');
    await seal('D');
    expect(requests.map((r) => r.line)).toEqual(['A', 'B']);
    await respond(1);
    expect(requests).toHaveLength(2);

    await act(async () => FakeAudio.instances[0].end());
    expect(requests.map((r) => r.line)).toEqual(['A', 'B', 'C']);
    expect(FakeAudio.instances).toHaveLength(1);
  });

  it('ignores an old response after cleanup, even if the transport ignores abort', async () => {
    await seal('A');
    act(() => hook.cleanup());
    expect(requests[0].signal.aborted).toBe(true);
    await seal('new');
    await respond(0);
    expect(FakeAudio.instances).toHaveLength(0);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    await respond(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toContain(btoa('audio-1'));
  });

  it('waits for an unfinished prefetch without duplicate requests or concurrent playback', async () => {
    await seal('A');
    await seal('B');
    await seal('C');
    await respond(0);
    await act(async () => FakeAudio.instances[0].end());
    expect(requests).toHaveLength(2);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'generating');
    await respond(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.line)).toEqual(['A', 'B', 'C']);
  });

  it('keeps generated audio paused and resumes playback and lookahead exactly once', async () => {
    await seal('A');
    await seal('B');
    act(() => hook.pause());
    await respond(0);
    expect(FakeAudio.instances[0].play).not.toHaveBeenCalled();
    expect(stateChange).not.toHaveBeenCalledWith('teacher', 'playing');
    expect(requests).toHaveLength(1);

    await act(async () => {
      hook.resume();
      hook.resume();
    });
    expect(FakeAudio.instances[0].play).toHaveBeenCalledOnce();
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'playing');
    expect(requests).toHaveLength(2);
    act(() => hook.pause());
    await respond(1);
    await act(async () => FakeAudio.instances[0].end());
    expect(FakeAudio.instances).toHaveLength(1);
    await act(async () => hook.resume());
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(2);
  });

  it('ignores a rejected resume that arrives after cleanup, with no line playing', async () => {
    await seal('A');
    await respond(0);
    const audio = FakeAudio.instances[0];
    act(() => hook.pause());
    let rejectResume!: (reason: unknown) => void;
    audio.play.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectResume = reject;
        }),
    );
    act(() => hook.resume());
    act(() => hook.cleanup());
    // The lesson is gone: the stale rejection must not count a segment done or
    // restart the queue it just cleared.
    await act(async () => {
      rejectResume(new Error('play rejected'));
    });
    expect(audio.paused).toBe(true);
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 0 });
    expect(FakeAudio.instances).toHaveLength(1);
  });

  it('shows speech only during media playback and retains the line across an interrupted play request', async () => {
    await seal('A');
    act(() => hook.pause());
    await respond(0);
    const audio = FakeAudio.instances[0];
    const pending = deferred<void>();
    audio.play.mockImplementationOnce(() => {
      audio.paused = false;
      return pending.promise;
    });
    act(() => hook.resume());
    expect(stateChange).not.toHaveBeenCalledWith('teacher', 'playing');
    act(() => hook.pause());
    await act(async () => hook.resume());
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'playing');
    await act(async () => pending.reject(new DOMException('Paused', 'AbortError')));
    expect(diagnostic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'stale',
        cause: 'pause',
        reason: 'abort',
        attempt: { sequence: 1, trigger: 'resume' },
      }),
    );
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'attempt', attempt: { sequence: 2, trigger: 'resume' } }),
    );
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    audio.dispatchEvent(new Event('waiting'));
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'generating');
    audio.dispatchEvent(new Event('playing'));
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'playing');
    await act(async () => audio.end());
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'idle');
  });

  it('ignores a play() rejection from a line that no longer owns the element', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    const audio = FakeAudio.instances[0];
    act(() => hook.pause());
    // Resume with a play() that has not settled yet, then drop the lesson and
    // let a new line take the element; the rejection arrives afterwards.
    let rejectResume!: (reason: unknown) => void;
    audio.play.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectResume = reject;
        }),
    );
    act(() => hook.resume());
    act(() => hook.cleanup());
    await seal('C');
    await respond(2);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(audio.src).toContain(btoa('audio-2'));
    await act(async () => {
      rejectResume(new Error('play rejected'));
    });
    // Line C keeps the element: the rejected resume belonged to line A.
    expect(audio.paused).toBe(false);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
  });

  it('aborts lookahead on cleanup and ignores stale audio events and failures', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    const oldAudio = FakeAudio.instances[0];
    // The handlers of the line that was playing, captured before cleanup — what
    // a late event from that line amounts to once the element is reused.
    const staleEnded = oldAudio.onended;
    const staleError = oldAudio.onerror;
    act(() => hook.cleanup());
    expect(requests[1].signal.aborted).toBe(true);
    expect(oldAudio.paused).toBe(true);
    expect(oldAudio.src).toBe('');
    expect(oldAudio.onended).toBeNull();
    expect(oldAudio.onerror).toBeNull();
    // Leaving the element on an empty src would point it at the page's own URL
    // and start a load that fails later; the source attribute goes instead.
    expect(oldAudio.load).toHaveBeenCalled();
    await seal('new');
    await respond(2);
    expect(FakeAudio.instances[0].src).toContain(btoa('audio-2'));
    await act(async () => {
      // A late failure from the aborted lookahead and the previous line's own
      // events: none of them may finish the line that owns the element now.
      requests[1].response.reject(new Error('late failure'));
      staleEnded?.();
      staleError?.();
    });
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].paused).toBe(false);
    expect(FakeAudio.instances[0].src).toContain(btoa('audio-2'));
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
  });

  it.each(['disable', 'unmount'])('cancels speculative work on %s', async (change) => {
    await seal('A');
    await seal('B');
    await respond(0);
    act(() => {
      if (change === 'unmount') root.unmount();
      else {
        enabled = false;
        root.render(createElement(Probe));
      }
    });
    expect(requests[1].signal.aborted).toBe(true);
    await respond(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].paused).toBe(true);
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 0 });
  });

  it('cancels lookahead on mute while preserving the current clip for unmute', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    const audio = FakeAudio.instances[0];
    mocks.settings.ttsMuted = true;
    enabled = false; // The real caller also derives enabled from !ttsMuted.
    act(() => root.render(createElement(Probe)));
    expect(requests[1].signal.aborted).toBe(true);
    expect(audio.paused).toBe(false);
    expect(audio.volume).toBe(0);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 0 });
    await respond(1); // A cancelled prefetch must never be consumed.
    mocks.settings.ttsMuted = false;
    enabled = true;
    await act(async () => root.render(createElement(Probe)));
    expect(audio.volume).toBe(0.7);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(requests.map((r) => r.line)).toEqual(['A', 'B', 'B']);
    await respond(2);
    await act(async () => audio.end());
    expect(FakeAudio.instances).toHaveLength(1);
    expect(audio.src).toContain(btoa('audio-2'));
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it('answers the hold check for one segment when given its ids', async () => {
    await seal('A');
    await seal('B');
    expect(hook.shouldHold('message', 'A').holding).toBe(true); // synthesizing at the head
    expect(hook.shouldHold('message', 'B').holding).toBe(true); // queued
    expect(hook.shouldHold('message', 'X').holding).toBe(false); // never queued
    await respond(0);
    await respond(1);
    await act(async () => FakeAudio.instances[0].end());
    // A has played while B plays: A's text no longer waits, the queue as a whole does.
    expect(hook.shouldHold('message', 'A').holding).toBe(false);
    expect(hook.shouldHold('message', 'B').holding).toBe(true);
    expect(hook.shouldHold().holding).toBe(true);
  });

  it('does not send a request after cancellation during voice-option resolution', async () => {
    const options = deferred<undefined>();
    mocks.voiceOptions.mockReturnValueOnce(options.promise);
    await seal('A');
    act(() => hook.cleanup());
    await act(async () => options.resolve(undefined));
    expect(requests).toHaveLength(0);
    expect(FakeAudio.instances).toHaveLength(0);
  });

  it('honors a mute applied while the current segment is still generating', async () => {
    await seal('A');
    mocks.settings.ttsMuted = true;
    enabled = false;
    act(() => root.render(createElement(Probe)));
    await respond(0);
    expect(FakeAudio.instances[0].volume).toBe(0);
    mocks.settings.ttsMuted = false;
    enabled = true;
    act(() => root.render(createElement(Probe)));
    expect(FakeAudio.instances[0].volume).toBe(0.7);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledOnce();
  });

  it('handles a prefetched generation failure only at its turn and advances to C', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seal('A');
    await seal('B');
    await seal('C');
    await respond(0);
    await act(async () =>
      requests[1].response.resolve(
        Response.json({ error: { code: 'GENERATION_FAILED', message: 'failed' } }, { status: 500 }),
      ),
    );
    expect(log).not.toHaveBeenCalled();
    expect(stateChange).toHaveBeenLastCalledWith('teacher', 'playing');
    await act(async () => FakeAudio.instances[0].end());
    expect(log).toHaveBeenCalledOnce();
    expect(requests.map((r) => r.line)).toEqual(['A', 'B', 'C']);
    await respond(2);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toContain(btoa('audio-2'));
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 2 });
  });

  it('retries a missing prefetched clone with its fallback before advancing the segment counter', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    agents = [
      teacher,
      {
        ...teacher,
        id: 'clone-teacher',
        voiceConfig: { providerId: 'qwen-tts', voiceId: 'clone-missing' },
      },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('A');
    await seal('B', 'clone-teacher');
    await respond(0);
    expect(requests[1].body.voice).toBe('clone-missing');
    await act(async () =>
      requests[1].response.resolve(
        Response.json(
          { error: { code: 'QWEN_VC_VOICE_NOT_FOUND', message: 'Missing clone' } },
          { status: 404 },
        ),
      ),
    );
    expect(mocks.warning).not.toHaveBeenCalled();
    await act(async () => FakeAudio.instances[0].end());
    expect(requests.map((r) => r.line)).toEqual(['A', 'B', 'B']);
    expect(requests[2].body).toMatchObject({ voice: 'alloy' });
    expect(requests[2].body).not.toHaveProperty('preview');
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
    expect(mocks.warning).toHaveBeenCalledOnce();
    await respond(2);
    await act(async () => FakeAudio.instances[0].end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
  });

  it('shows reclone guidance for an incompatible saved voice without queuing a substitute', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    agents = [
      teacher,
      {
        ...teacher,
        id: 'clone-teacher',
        voiceConfig: { providerId: 'qwen-tts', voiceId: 'qwen-tts-vc-retired-id' },
      },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('A');
    await seal('B', 'clone-teacher');
    await respond(0);
    await act(async () =>
      requests[1].response.resolve(
        Response.json(
          { error: { code: 'QWEN_VC_RECLONE_REQUIRED', message: 'Re-clone this saved voice' } },
          { status: 400 },
        ),
      ),
    );
    await act(async () => FakeAudio.instances[0].end());
    expect(requests.map((r) => r.line)).toEqual(['A', 'B']);
    expect(mocks.warning).toHaveBeenCalledExactlyOnceWith('settings.qwenCloneMigrationHint');
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
  });

  it('preserves browser/server ordering and resumes after browser speech ends while paused', async () => {
    agents = [
      teacher,
      {
        ...teacher,
        id: 'browser-teacher',
        voiceConfig: { providerId: 'browser-native-tts', voiceId: 'browser-voice' },
      },
    ];
    act(() => root.render(createElement(Probe)));
    await seal('A');
    await seal('B', 'browser-teacher');
    await seal('C');
    await respond(0);
    expect(requests).toHaveLength(1);
    expect(mocks.speak).not.toHaveBeenCalled();
    await act(async () => FakeAudio.instances[0].end());
    expect(mocks.speak).toHaveBeenCalledWith('Sentence B.', 'browser-voice');
    expect(stateChange).toHaveBeenLastCalledWith('browser-teacher', 'generating');
    act(() => mocks.browserOptions.onStart?.());
    expect(stateChange).toHaveBeenLastCalledWith('browser-teacher', 'playing');
    expect(requests.map((r) => r.line)).toEqual(['A', 'C']);
    act(() => hook.pause());
    expect(mocks.pause).toHaveBeenCalledOnce();
    await respond(1);
    act(() => mocks.browserOptions.onEnd?.());
    expect(FakeAudio.instances).toHaveLength(1);
    await act(async () => hook.resume());
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(2);
  });

  it('finishes a browser line that cannot be spoken and moves on to the next one', async () => {
    agents = [
      teacher,
      {
        ...teacher,
        id: 'browser-teacher',
        voiceConfig: { providerId: 'browser-native-tts', voiceId: 'browser-voice' },
      },
    ];
    act(() => root.render(createElement(Probe)));
    mocks.speak.mockResolvedValueOnce(false);
    await seal('A', 'browser-teacher');
    await seal('B', 'browser-teacher');
    expect(mocks.speak.mock.calls.map(([text]) => text)).toEqual(['Sentence A.', 'Sentence B.']);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
    act(() => mocks.browserOptions.onEnd?.());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
  });

  it('gives browser speech the discussion speed, volume, mute and language', async () => {
    mocks.settings.ttsSpeed = 1.5;
    mocks.settings.playbackSpeed = 2;
    mocks.settings.ttsVolume = 0.4;
    act(() => root.render(createElement(Probe)));
    expect(mocks.browserOptions.getSettings?.()).toEqual({
      locale: 'en',
      rate: 3,
      volume: 0.4,
      muted: false,
    });

    // Read per sentence: a later change shows up on the next read.
    mocks.settings.ttsMuted = true;
    mocks.settings.playbackSpeed = 1;
    act(() => root.render(createElement(Probe)));
    expect(mocks.browserOptions.getSettings?.()).toMatchObject({ rate: 1.5, muted: true });
  });

  it('applies current playback speed and volume when consuming prepared audio', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    await respond(1);
    mocks.settings.playbackSpeed = 1.5;
    mocks.settings.ttsVolume = 0.3;
    act(() => root.render(createElement(Probe)));
    expect(FakeAudio.instances[0].playbackRate).toBe(1.5);
    await act(async () => FakeAudio.instances[0].end());
    // Same element for the second line: settings are re-applied per line.
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toContain(btoa('audio-1'));
    expect(FakeAudio.instances[0].playbackRate).toBe(1.5);
    expect(FakeAudio.instances[0].volume).toBe(0.3);
  });

  it('advances once if playback errors, even if an ended event arrives afterward', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    await respond(1);
    const audio = FakeAudio.instances[0];
    await act(async () => {
      audio.dispatchEvent(new Event('error'));
      audio.end();
    });
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(2);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
  });

  it('advances after a rejected resume without leaving prepared audio stuck', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    await respond(1);
    act(() => hook.pause());
    FakeAudio.instances[0].play.mockRejectedValueOnce(new Error('play rejected'));
    await act(async () => hook.resume());
    // Reused element: line A, the refused resume attempt, then line B — all on
    // the one element, which is why the count is three rather than two.
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].play).toHaveBeenCalledTimes(3);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
  });
});

/**
 * Mobile autoplay policy for discussion narration.
 *
 * Mobile browsers only let a programmatic `play()` through on the element a
 * user gesture has already reached. A player that mints one element per
 * discussion line therefore goes silent from the second line on — the lesson
 * keeps advancing while the speech is refused with NotAllowedError.
 */
describe('discussion TTS under a mobile autoplay policy', () => {
  /**
   * Mobile rule: activation is per element and sticky. An element that has never
   * played is refused; the first element stands in for the one the user's gesture
   * reached, so it is allowed to play once.
   *
   * What this can and cannot show: it shows that one element serves every line
   * instead of one per line (the bug), and it shows the hook's behaviour when a
   * play() is refused. It cannot show that the first play() of the discussion
   * element is allowed on a real device. That requires a device check.
   */
  class PolicyAudio extends FakeAudio {
    activated = false;
    play = vi.fn(async () => {
      if (!this.activated) {
        throw Object.assign(new Error('play() failed because the user did not interact'), {
          name: 'NotAllowedError',
        });
      }
      this.paused = false;
    });

    constructor(src?: string) {
      super(src);
      // `super()` registers this instance, so the first element created is the
      // one the gesture reached.
      this.activated = FakeAudio.instances.length === 1;
    }
  }

  beforeEach(() => {
    // Re-render with the policy stub so element creation is governed by it.
    resetDiscussionAudioElementForTests();
    act(() => root.unmount());
    vi.stubGlobal('Audio', PolicyAudio);
    root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(Probe)));
  });

  it('plays every line through the single element the gesture unlocked', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    await respond(1);
    const audio = FakeAudio.instances[0];
    expect(audio.play).toHaveBeenCalledOnce();
    await act(async () => audio.end());
    expect(FakeAudio.instances).toHaveLength(1);
    expect(audio.src).toContain(btoa('audio-1'));
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(hook.shouldHold()).toEqual({ holding: true, segmentDone: 1 });
    await act(async () => audio.end());
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 2 });
  });

  it('keeps pause and resume on the reused element', async () => {
    await seal('A');
    await seal('B');
    await respond(0);
    await respond(1);
    const audio = FakeAudio.instances[0];
    act(() => hook.pause());
    expect(audio.pause).toHaveBeenCalledOnce();
    await act(async () => hook.resume());
    expect(audio.play).toHaveBeenCalledTimes(2);
    await act(async () => audio.end());
    expect(audio.src).toContain(btoa('audio-1'));
    expect(audio.play).toHaveBeenCalledTimes(3);
  });
});

describe('discussion audio activation', () => {
  it('primes once across microphone and send without synthesizing or counting silence', async () => {
    hook.prime();
    hook.prime();
    const audio = FakeAudio.instances[0];
    expect(audio.play).toHaveBeenCalledOnce();
    expect(audio.src).toMatch(/^data:audio\/wav/);
    audio.end();
    hook.cleanup('new_message');
    hook.prime();
    expect(audio.play).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
    expect(playbackEvent).not.toHaveBeenCalled();
    expect(diagnostic).not.toHaveBeenCalled();
    expect(hook.shouldHold()).toEqual({ holding: false, segmentDone: 0 });
    await seal('A');
    await respond(0);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.src).toContain(btoa('audio-0'));
  });

  it('ignores a late rejection when a real line has taken over, even when paused', async () => {
    const audio = getDiscussionAudioElement();
    const pending = deferred<void>();
    vi.mocked(audio.play).mockReturnValueOnce(pending.promise);
    hook.prime();
    await seal('A');
    await respond(0);
    act(() => hook.pause());
    hook.prime();
    await act(async () => pending.reject(new DOMException('', 'AbortError')));
    expect(audio.src).toContain(btoa('audio-0'));
    expect(audio.play).toHaveBeenCalledTimes(2);
    await act(async () => hook.resume());
    expect(audio.play).toHaveBeenCalledTimes(3);
  });

  it('allows the next gesture to try again after a refusal', async () => {
    const audio = getDiscussionAudioElement();
    vi.mocked(audio.play).mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    await act(async () => hook.prime());
    expect(audio.src).toBe('');
    hook.prime();
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(playbackEvent).not.toHaveBeenCalled();
  });

  it('does not prime muted or zero-volume playback', () => {
    mocks.settings.ttsMuted = true;
    act(() => root.render(createElement(Probe)));
    hook.prime();
    mocks.settings.ttsMuted = false;
    mocks.settings.ttsVolume = 0;
    act(() => root.render(createElement(Probe)));
    hook.prime();
    expect(FakeAudio.instances).toHaveLength(0);
  });
});
