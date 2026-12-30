// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const speechClientMock = vi.hoisted(() => ({
  synthesizeSpeech: vi.fn(),
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en-US', t: (key: string) => key }),
}));

vi.mock('@/lib/speech-client', () => ({
  synthesizeSpeech: speechClientMock.synthesizeSpeech,
}));

import { isBrowserTTSAbortError, playBrowserTTSPreview } from '@/lib/audio/browser-tts-preview';
import { useTTSPreview } from '@/lib/audio/use-tts-preview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mountHook<T>(hook: () => T) {
  let current!: T;
  function Probe() {
    current = hook();
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(createElement(Probe)));
  return {
    get current() {
      return current;
    },
    unmount() {
      act(() => root.unmount());
    },
  };
}

class MockUtterance {
  text: string;
  lang = '';
  rate = 1;
  voice: SpeechSynthesisVoice | null = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

beforeEach(() => {
  speechClientMock.synthesizeSpeech.mockReset();
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('playBrowserTTSPreview', () => {
  it('rejects immediately when Speech Synthesis API is unavailable', async () => {
    vi.stubGlobal('speechSynthesis', undefined);
    vi.stubGlobal('SpeechSynthesisUtterance', undefined);

    const { promise } = playBrowserTTSPreview({ text: 'Hello' });
    await expect(promise).rejects.toThrow(/does not support Speech Synthesis API/);
  });

  it('rejects when no browser voices are available', async () => {
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [],
      cancel: vi.fn(),
      speak: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    vi.useFakeTimers();
    const { promise } = playBrowserTTSPreview({ text: 'Hello' });
    const assertion = expect(promise).rejects.toThrow(/No browser TTS voices available/);
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
  });

  it('resolves after start and end, and rejects when ending before start', async () => {
    const utterances: MockUtterance[] = [];
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [{ voiceURI: 'v1', name: 'Voice 1', lang: 'en-US' }],
      cancel: vi.fn(),
      speak(utterance: MockUtterance) {
        utterances.push(utterance);
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const ok = playBrowserTTSPreview({ text: 'Hello', voice: 'v1', rate: 1.1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(utterances).toHaveLength(1);
    utterances[0].onstart?.();
    utterances[0].onend?.();
    await expect(ok.promise).resolves.toBeUndefined();

    const premature = playBrowserTTSPreview({ text: 'Hello', voice: 'v1' });
    await Promise.resolve();
    await Promise.resolve();
    utterances[1].onend?.();
    await expect(premature.promise).rejects.toThrow(/ended before playback started/);
  });

  it('maps cancel and interrupted errors to AbortError and times out hung playback', async () => {
    const utterances: MockUtterance[] = [];
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [{ voiceURI: 'v1', name: 'Voice 1', lang: 'en-US' }],
      cancel: vi.fn(),
      speak(utterance: MockUtterance) {
        utterances.push(utterance);
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const canceled = playBrowserTTSPreview({ text: 'Cancel me', voice: 'v1' });
    canceled.cancel();
    await expect(canceled.promise).rejects.toSatisfy((error) => isBrowserTTSAbortError(error));

    const interrupted = playBrowserTTSPreview({ text: 'Interrupt me', voice: 'v1' });
    await Promise.resolve();
    await Promise.resolve();
    utterances.at(-1)?.onerror?.({ error: 'interrupted' });
    await expect(interrupted.promise).rejects.toSatisfy((error) => isBrowserTTSAbortError(error));

    vi.useFakeTimers();
    const hung = playBrowserTTSPreview({ text: 'Never finishes', voice: 'v1' });
    const timeoutExpectation = expect(hung.promise).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(30_000);
    await timeoutExpectation;
  });
});

describe('useTTSPreview', () => {
  it('plays server-synthesized audio, updates preview state, and cleans up object URLs', async () => {
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const audioInstances: Array<{
      src: string;
      pause: ReturnType<typeof vi.fn>;
      play: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:preview-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    vi.stubGlobal(
      'Audio',
      class {
        src: string;
        pause = vi.fn();
        play = vi.fn().mockResolvedValue(undefined);
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(url: string) {
          this.src = url;
          audioInstances.push(this);
        }
      },
    );

    try {
      speechClientMock.synthesizeSpeech.mockResolvedValueOnce({
        audio: btoa('fake-mp3-bytes'),
        format: 'mp3',
      });

      const hook = mountHook(() => useTTSPreview());
      expect(hook.current.previewing).toBe(false);

      await act(async () => {
        await hook.current.startPreview({
          text: 'Test narration',
          providerId: 'elevenlabs-tts',
          voice: 'voice-abc',
          speed: 1.0,
          previewProvider: 'my-elevenlabs',
          previewModel: 'eleven_flash_v2_5',
        });
      });

      expect(speechClientMock.synthesizeSpeech).toHaveBeenCalledWith({
        text: 'Test narration',
        voice: 'voice-abc',
        speed: 1.0,
        providerOptions: undefined,
        preview: { provider: 'my-elevenlabs', model: 'eleven_flash_v2_5' },
      });
      expect(hook.current.previewing).toBe(true);
      expect(hook.current.previewingVoiceId).toBe('voice-abc');
      expect(audioInstances).toHaveLength(1);
      expect(audioInstances[0].play).toHaveBeenCalledOnce();

      act(() => {
        audioInstances[0].onended?.();
      });
      expect(hook.current.previewing).toBe(false);
      expect(hook.current.previewingVoiceId).toBeNull();

      hook.unmount();
      expect(revokedUrls).toEqual(['blob:preview-1']);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('rethrows non-abort server failures and resets preview state', async () => {
    speechClientMock.synthesizeSpeech.mockResolvedValueOnce({ audio: '' });

    const hook = mountHook(() => useTTSPreview());
    await expect(
      act(async () => {
        await hook.current.startPreview({
          text: 'Empty',
          providerId: 'openai-tts',
          voice: 'alloy',
          speed: 1,
        });
      }),
    ).rejects.toThrow('TTS preview failed');

    expect(hook.current.previewing).toBe(false);
    expect(hook.current.previewingVoiceId).toBeNull();
  });

  it('swallows browser AbortError when stopPreview interrupts browser playback', async () => {
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [{ voiceURI: 'v1', name: 'Voice 1', lang: 'en-US' }],
      cancel: vi.fn(),
      speak: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const hook = mountHook(() => useTTSPreview());
    let previewPromise!: Promise<void>;
    act(() => {
      previewPromise = hook.current.startPreview({
        text: 'Stop mid-flight',
        providerId: 'browser-native-tts',
        voice: 'v1',
        speed: 1,
      });
    });
    expect(hook.current.previewing).toBe(true);

    act(() => {
      hook.current.stopPreview();
    });
    await expect(previewPromise).resolves.toBeUndefined();
    expect(hook.current.previewing).toBe(false);
  });
});
