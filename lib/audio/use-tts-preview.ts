'use client';

import { useState, useRef, useCallback, useEffect } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { synthesizeSpeech } from '@/lib/speech-client';
import { isBrowserTTSAbortError, playBrowserTTSPreview } from '@/lib/audio/browser-tts-preview';

export interface TTSPreviewOptions {
  text: string;
  /**
   * The provider the voice belongs to: browser speech plays here, anything
   * else is synthesized by the server with the `tts` slot's provider.
   */
  providerId: string;
  voice: string;
  speed: number;
  providerOptions?: object;
  /**
   * A saved provider to preview instead of the `tts` slot's (the settings'
   * test of a service), with an optional model: the server uses its stored
   * configuration.
   */
  previewProvider?: string;
  previewModel?: string;
}

/**
 * Shared hook for TTS preview playback (browser-native and API-based).
 *
 * - `previewing`: true while a preview is active (including audio playback)
 * - `previewingVoiceId`: the voice being generated or played
 * - `startPreview(opts)`: start a preview; rejects with non-abort errors
 * - `stopPreview()`: cancel any active preview and reset state
 */
export function useTTSPreview() {
  const { locale } = useI18n();
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const requestIdRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  /** Cancel in-flight work and release resources (no state update). */
  const cleanup = useCallback(() => {
    requestIdRef.current += 1;
    cancelRef.current?.();
    cancelRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }, []);

  /** Cancel any active preview and reset the previewing flag. */
  const stopPreview = useCallback(() => {
    cleanup();
    setPreviewingVoiceId(null);
  }, [cleanup]);

  // Cleanup on unmount (skip state update to avoid React warnings).
  useEffect(() => cleanup, [cleanup]);

  /**
   * Start a TTS preview.
   * Abort errors are swallowed; all other errors are re-thrown for the caller.
   */
  const startPreview = useCallback(
    async (options: TTSPreviewOptions): Promise<void> => {
      cleanup();
      const requestId = ++requestIdRef.current;
      const isStale = () => requestIdRef.current !== requestId;

      setPreviewingVoiceId(options.voice);
      try {
        if (options.providerId === 'browser-native-tts') {
          // Rejects when speech is unsupported or no voices load.
          const controller = playBrowserTTSPreview({
            text: options.text,
            voice: options.voice,
            rate: options.speed,
            locale,
          });
          cancelRef.current = controller.cancel;
          await controller.promise;
          if (!isStale()) {
            cancelRef.current = null;
            setPreviewingVoiceId(null);
          }
          return;
        }

        // API-based TTS
        const speech = await synthesizeSpeech({
          text: options.text,
          voice: options.voice,
          speed: options.speed,
          providerOptions: options.providerOptions && { ...options.providerOptions },
          ...(options.previewProvider && {
            preview: {
              provider: options.previewProvider,
              model: options.previewModel || undefined,
            },
          }),
        });
        if (isStale()) return;
        if (!speech.audio) throw new Error('TTS preview failed');

        // Decode base64 → Blob → Object URL
        const binaryStr = atob(speech.audio);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: `audio/${speech.format || 'mp3'}` });

        if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
        const url = URL.createObjectURL(blob);
        audioUrlRef.current = url;

        const audio = new Audio(url);
        audioRef.current = audio;
        audio.onended = () => {
          if (!isStale()) {
            audioRef.current = null;
            setPreviewingVoiceId(null);
          }
        };
        audio.onerror = () => {
          if (!isStale()) {
            audioRef.current = null;
            setPreviewingVoiceId(null);
          }
        };
        await audio.play();
      } catch (error) {
        if (!isStale()) {
          cancelRef.current = null;
          setPreviewingVoiceId(null);
        }
        if (!isBrowserTTSAbortError(error)) {
          throw error;
        }
      }
    },
    [cleanup, locale],
  );

  return { previewing: previewingVoiceId !== null, previewingVoiceId, startPreview, stopPreview };
}
