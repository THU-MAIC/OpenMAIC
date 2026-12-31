'use client';

import { BrowserSpeechPlayer } from '@/lib/audio/browser-speech-player';
import { getBrowserVoiceCatalog } from '@/lib/audio/browser-speech-synthesis';

const BROWSER_PREVIEW_TIMEOUT_MS = 30_000;

export interface PlayBrowserTTSPreviewOptions {
  text: string;
  voice?: string;
  rate?: number;
  /** Preferred UI locale when the text lacks a clear language signal. */
  locale?: string;
}

export interface BrowserTTSPreviewHandle {
  promise: Promise<void>;
  cancel: () => void;
}

function buildAbortError(): Error {
  const error = new Error('Browser TTS preview canceled');
  error.name = 'AbortError';
  return error;
}

export function isBrowserTTSAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Speak a short preview utterance through the browser Web Speech API.
 *
 * Resolves only after playback actually begins and finishes cleanly; rejects
 * with an `AbortError` when canceled or preempted by another utterance, or
 * with a standard `Error` on timeout, missing voices, or synthesis failure.
 */
export function playBrowserTTSPreview(
  options: PlayBrowserTTSPreviewOptions,
): BrowserTTSPreviewHandle {
  const player = new BrowserSpeechPlayer({ stallGuard: false });

  if (!player.isSupported()) {
    return {
      promise: Promise.reject(new Error('Browser does not support Speech Synthesis API')),
      cancel: () => {},
    };
  }

  let finished = false;
  let playbackStarted = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let complete: (failure?: unknown) => void = () => {};

  const promise = new Promise<void>((resolve, reject) => {
    complete = (failure?: unknown) => {
      if (finished) return;
      finished = true;

      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }

      player.destroy();

      if (failure === undefined) {
        resolve();
      } else {
        reject(failure);
      }
    };
  });

  const runPreview = async () => {
    const availableVoices = await getBrowserVoiceCatalog().load();
    if (finished) return;

    if (availableVoices.length === 0) {
      complete(new Error('No browser TTS voices available'));
      return;
    }

    player.onStart(() => {
      playbackStarted = true;
    });

    player.onEnded(() => {
      complete(
        playbackStarted
          ? undefined
          : new Error('Browser TTS preview ended before playback started'),
      );
    });

    player.onError(({ code }) => {
      const error =
        code === 'canceled' || code === 'interrupted' ? buildAbortError() : new Error(code);
      complete(error);
    });

    timeoutHandle = setTimeout(() => {
      complete(new Error('Browser TTS preview timed out'));
    }, BROWSER_PREVIEW_TIMEOUT_MS);

    const accepted = await player.play(options.text, {
      voice: options.voice,
      rate: options.rate ?? 1,
      locale: options.locale,
    });

    if (!accepted) {
      complete(new Error('Browser TTS preview ended before playback started'));
    }
  };

  void runPreview().catch((error: unknown) => {
    complete(error);
  });

  return {
    promise,
    cancel: () => complete(buildAbortError()),
  };
}
