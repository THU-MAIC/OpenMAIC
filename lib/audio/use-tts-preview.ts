'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { isBrowserTTSAbortError, playBrowserTTSPreview } from '@/lib/audio/browser-tts-preview';
import { useI18n } from '@/lib/hooks/use-i18n';
import { synthesizeSpeech } from '@/lib/speech-client';

export interface TTSPreviewOptions {
  text: string;
  /**
   * Provider owning the selected voice. `'browser-native-tts'` plays locally
   * via Web Speech API; all other providers synthesize audio through the server.
   */
  providerId: string;
  voice: string;
  speed: number;
  providerOptions?: object;
  /**
   * Optional stored provider override used when previewing a specific service
   * configuration in settings rather than the active `tts` slot.
   */
  previewProvider?: string;
  previewModel?: string;
}

function decodeBase64AudioBlob(base64Audio: string, format?: string): Blob {
  const binary = atob(base64Audio);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: `audio/${format || 'mp3'}` });
}

/**
 * Shared React hook for voice preview playback across browser-native and
 * server-synthesized TTS providers.
 */
export function useTTSPreview() {
  const { locale } = useI18n();
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);

  const generationRef = useRef(0);
  const cancelBrowserPreviewRef = useRef<(() => void) | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeObjectUrlRef = useRef<string | null>(null);

  const releaseActiveResources = useCallback(() => {
    generationRef.current += 1;

    cancelBrowserPreviewRef.current?.();
    cancelBrowserPreviewRef.current = null;

    if (activeAudioRef.current) {
      activeAudioRef.current.pause();
      activeAudioRef.current = null;
    }

    if (activeObjectUrlRef.current) {
      URL.revokeObjectURL(activeObjectUrlRef.current);
      activeObjectUrlRef.current = null;
    }
  }, []);

  const stopPreview = useCallback(() => {
    releaseActiveResources();
    setPreviewingVoiceId(null);
  }, [releaseActiveResources]);

  useEffect(() => releaseActiveResources, [releaseActiveResources]);

  const startPreview = useCallback(
    async (options: TTSPreviewOptions): Promise<void> => {
      releaseActiveResources();
      const generation = ++generationRef.current;
      const isCurrent = () => generationRef.current === generation;

      setPreviewingVoiceId(options.voice);

      try {
        if (options.providerId === 'browser-native-tts') {
          const handle = playBrowserTTSPreview({
            text: options.text,
            voice: options.voice,
            rate: options.speed,
            locale,
          });
          cancelBrowserPreviewRef.current = handle.cancel;
          await handle.promise;

          if (isCurrent()) {
            cancelBrowserPreviewRef.current = null;
            setPreviewingVoiceId(null);
          }
          return;
        }

        const synthesized = await synthesizeSpeech({
          text: options.text,
          voice: options.voice,
          speed: options.speed,
          providerOptions: options.providerOptions ? { ...options.providerOptions } : undefined,
          ...(options.previewProvider && {
            preview: {
              provider: options.previewProvider,
              model: options.previewModel || undefined,
            },
          }),
        });

        if (!isCurrent()) return;
        if (!synthesized.audio) {
          throw new Error('TTS preview failed');
        }

        const audioBlob = decodeBase64AudioBlob(synthesized.audio, synthesized.format);
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
        }

        const objectUrl = URL.createObjectURL(audioBlob);
        activeObjectUrlRef.current = objectUrl;

        const audio = new Audio(objectUrl);
        activeAudioRef.current = audio;

        const finishPlayback = () => {
          if (!isCurrent()) return;
          activeAudioRef.current = null;
          setPreviewingVoiceId(null);
        };

        audio.onended = finishPlayback;
        audio.onerror = finishPlayback;

        await audio.play();
      } catch (error) {
        if (isCurrent()) {
          cancelBrowserPreviewRef.current = null;
          setPreviewingVoiceId(null);
        }
        if (!isBrowserTTSAbortError(error)) {
          throw error;
        }
      }
    },
    [locale, releaseActiveResources],
  );

  return {
    previewing: previewingVoiceId !== null,
    previewingVoiceId,
    startPreview,
    stopPreview,
  };
}
