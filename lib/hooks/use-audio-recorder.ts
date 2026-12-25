import { useState, useRef, useCallback, useEffect } from 'react';
import type { ASRProviderId } from '@/lib/audio/types';
import { normalizeASRUploadAudio } from '@/lib/audio/wav-utils';
import { loadModelCapabilities } from '@/lib/model-settings/capabilities';
import { createLogger } from '@/lib/logger';
import { useI18n } from '@/lib/hooks/use-i18n';
import { errorText } from '@/lib/i18n/error-text';
import { courseHeader } from '@/lib/service-course';

const log = createLogger('AudioRecorder');

/** A transcription the server refused; its message is for the console. */
class TranscriptionError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

/** The sentence of a failed transcription. The codes speak of the model service, so few apply. */
function transcriptionFailureText(t: (key: string) => string, error: unknown): string {
  if (!(error instanceof TranscriptionError)) return t('voice.error.failed');
  if (error.code === 'ASR_INPUT_TOO_LARGE') return t('voice.error.tooLarge');
  return errorText(t, error.code, 'voice.error.failed');
}

/** What the browser's own recognition says by the error it reports. */
const RECOGNITION_ERRORS: Readonly<Record<string, string>> = {
  'no-speech': 'voice.error.noSpeech',
  'audio-capture': 'voice.error.noMicrophone',
  'not-allowed': 'voice.error.microphoneDenied',
  'service-not-allowed': 'voice.error.microphoneDenied',
  network: 'voice.error.network',
};

/**
 * Form fields `/api/transcription` reads. Caller-supplied transcription fields
 * with these names are dropped, so they cannot replace the audio or language
 * or choose a provider.
 */
export const TRANSCRIPTION_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'audio',
  'language',
  'providerId',
  'modelId',
  'apiKey',
  'baseUrl',
  'previewProvider',
  'previewModel',
]);

/**
 * The provider the workspace's asr slot resolves to (its registry id), and the
 * user's language for it. The provider, model and key are the server's.
 */
async function asrSetup(locale: string): Promise<{
  providerId: ASRProviderId;
  modelId?: string;
  language: string;
} | null> {
  const [{ asr }, { useSettingsStore, resolveASRLanguage }] = await Promise.all([
    loadModelCapabilities(),
    import('@/lib/store/settings'),
  ]);
  if (!asr) return null;
  const providerId = asr.registryId as ASRProviderId;
  return {
    providerId,
    modelId: asr.modelId,
    language: resolveASRLanguage(providerId, useSettingsStore.getState().asrLanguage, locale),
  };
}

// Window.SpeechRecognition / webkitSpeechRecognition have minimal constructor
// declarations in types/web-speech.d.ts; this hook casts the richer instance.

export interface UseAudioRecorderOptions {
  onTranscription?: (text: string, attribution?: { callId: string }) => void;
  /** Called with a sentence in the user's language. */
  onError?: (error: string) => void;
  /** When true and using browser-native ASR, recognition stays active until explicitly stopped. */
  continuous?: boolean;
  /** The recorder is part of an open course, which its transcriptions belong to. */
  inCourse?: boolean;
  /**
   * Extra fields for the server transcription request, for example to relate
   * it to the caller's context. The latest value is read when a recording is
   * uploaded. Names the transcription route reads are ignored. Browser-native
   * recognition sends no request, so it does not use them.
   */
  transcriptionFields?: Readonly<Record<string, string>>;
}

export function useAudioRecorder(options: UseAudioRecorderOptions = {}) {
  const {
    onTranscription,
    onError,
    continuous = false,
    inCourse = false,
    transcriptionFields,
  } = options;
  const { locale, t } = useI18n();
  const localeRef = useRef(locale);
  const tRef = useRef(t);
  useEffect(() => {
    localeRef.current = locale;
    tRef.current = t;
  }, [locale, t]);
  const transcriptionFieldsRef = useRef(transcriptionFields);
  useEffect(() => {
    transcriptionFieldsRef.current = transcriptionFields;
  }, [transcriptionFields]);

  const [isStarting, setIsStarting] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Web Speech API not typed
  const speechRecognitionRef = useRef<any>(null);
  // Synchronous lock to prevent rapid re-entry (React state updates are async)
  const busyRef = useRef(false);
  const mountedRef = useRef(false);
  const sessionRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const transcriptionAbortRef = useRef<AbortController | null>(null);

  const isCurrentSession = useCallback(
    (session: number) => mountedRef.current && sessionRef.current === session,
    [],
  );

  const clearRecordingTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Resource-only cleanup: safe during unmount, without uploading or updating state.
  const releaseResources = useCallback(() => {
    clearRecordingTimer();
    transcriptionAbortRef.current?.abort();
    transcriptionAbortRef.current = null;
    const recognition = speechRecognitionRef.current;
    speechRecognitionRef.current = null;
    if (recognition) {
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        recognition.abort();
      } catch {
        // An already-ended recognizer must not prevent the remaining cleanup.
      }
    }
    const mediaRecorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (mediaRecorder) {
      mediaRecorder.ondataavailable = null;
      mediaRecorder.onstop = null;
      try {
        if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
      } catch {
        // Always release the tracks even if the recorder has already stopped.
      }
    }
    const stream = streamRef.current ?? mediaRecorder?.stream;
    streamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    audioChunksRef.current = [];
    busyRef.current = false;
  }, [clearRecordingTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionRef.current += 1;
      releaseResources();
    };
  }, [releaseResources]);

  // Send audio to server for transcription
  const transcribeAudio = useCallback(
    async (audioBlob: Blob, session: number) => {
      if (!isCurrentSession(session)) return;
      const controller = new AbortController();
      transcriptionAbortRef.current = controller;
      setIsProcessing(true);

      try {
        const formData = new FormData();

        // The asr slot names the provider and model on the server; the
        // upload format and the language follow the provider it resolves to.
        // onstop 持有开始录音时的回调；转录时读取最新语言，避免录音期间切换界面后仍用旧值。
        const setup = typeof window !== 'undefined' ? await asrSetup(localeRef.current) : null;
        if (setup) {
          const uploadAudio = await normalizeASRUploadAudio(
            setup.providerId,
            audioBlob,
            setup.modelId,
          );
          formData.append('audio', uploadAudio.blob, uploadAudio.fileName);
          formData.append('language', setup.language);
        } else {
          formData.append('audio', audioBlob, 'recording.webm');
        }
        for (const [name, value] of Object.entries(transcriptionFieldsRef.current ?? {})) {
          if (TRANSCRIPTION_REQUEST_FIELDS.has(name)) {
            log.warn(`Ignoring reserved transcription field: ${name}`);
            continue;
          }
          formData.append(name, value);
        }

        const courseId = inCourse
          ? (await import('@/lib/store/stage')).useStageStore.getState().stage?.id
          : undefined;
        if (!isCurrentSession(session)) return;
        const response = await fetch('/api/transcription', {
          method: 'POST',
          headers: courseHeader(courseId),
          body: formData,
          signal: controller.signal,
        });

        if (!response.ok) {
          const refusal = await response.json().catch(() => null);
          throw new TranscriptionError(
            `Transcription failed (${response.status}): ${refusal?.error ?? ''}`,
            typeof refusal?.errorCode === 'string' ? refusal.errorCode : undefined,
          );
        }

        const result = await response.json();
        if (isCurrentSession(session)) {
          if (typeof result.callId === 'string' && result.callId)
            onTranscription?.(result.text, { callId: result.callId });
          else onTranscription?.(result.text);
        }
      } catch (error) {
        if (!isCurrentSession(session) || controller.signal.aborted) return;
        log.error('Transcription error:', error);
        onError?.(transcriptionFailureText(tRef.current, error));
      } finally {
        if (isCurrentSession(session)) {
          transcriptionAbortRef.current = null;
          busyRef.current = false;
          setIsProcessing(false);
          setRecordingTime(0);
        }
      }
    },
    [onTranscription, onError, isCurrentSession],
  );

  // Start recording
  const startRecording = useCallback(async () => {
    // Synchronous lock — React state is async so isRecording may be stale
    if (!mountedRef.current || busyRef.current) return;
    const session = ++sessionRef.current;
    busyRef.current = true;
    setIsStarting(true);
    try {
      // Get current ASR configuration
      if (typeof window !== 'undefined') {
        // Nothing to record with when the asr slot is off or unassigned.
        const setup = await asrSetup(locale);
        if (!isCurrentSession(session)) return;
        if (!setup) {
          // Release the lock: a later click (once speech input is set up) must work.
          busyRef.current = false;
          setIsStarting(false);
          onError?.(tRef.current('voice.error.notConfigured'));
          return;
        }
        const asrLanguage = setup.language;

        // Use browser native ASR if configured
        if (setup.providerId === 'browser-native') {
          // Check if Speech Recognition is supported
          if (!window.SpeechRecognition && !window.webkitSpeechRecognition) {
            busyRef.current = false;
            setIsStarting(false);
            onError?.(tRef.current('voice.error.unsupported'));
            return;
          }

          const SpeechRecognitionCtor = (window.SpeechRecognition ||
            window.webkitSpeechRecognition)!;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Web Speech API instance shape isn't in lib.dom
          const recognition: any = new SpeechRecognitionCtor();

          recognition.lang = asrLanguage;
          recognition.continuous = continuous;
          recognition.interimResults = false;

          recognition.onstart = () => {
            if (!isCurrentSession(session)) return;
            setIsStarting(false);
            setIsRecording(true);
            setRecordingTime(0);

            // Start timer
            timerRef.current = setInterval(() => {
              setRecordingTime((prev) => prev + 1);
            }, 1000);
          };

          recognition.onresult = (event: {
            resultIndex: number;
            results: {
              [index: number]: {
                isFinal: boolean;
                [index: number]: { transcript: string };
              };
              length: number;
            };
          }) => {
            if (!isCurrentSession(session)) return;
            let transcript = '';
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const result = event.results[i];
              if (result.isFinal && result[0]?.transcript) {
                transcript += result[0].transcript;
              }
            }
            if (transcript) {
              onTranscription?.(transcript);
            }
          };

          recognition.onerror = (event: { error: string }) => {
            if (!isCurrentSession(session)) return;
            setIsProcessing(false);
            setIsStarting(false);
            log.error('Speech recognition error:', event.error);

            if (event.error === 'aborted') {
              // Non-fatal: caused by our own cancel/stop logic or rapid toggle
              busyRef.current = false;
              setIsRecording(false);
              setRecordingTime(0);
              if (timerRef.current) {
                clearInterval(timerRef.current);
                timerRef.current = null;
              }
              return;
            }

            onError?.(
              tRef.current(
                Object.hasOwn(RECOGNITION_ERRORS, event.error)
                  ? RECOGNITION_ERRORS[event.error]
                  : 'voice.error.failed',
              ),
            );
            busyRef.current = false;
            setIsRecording(false);
            setRecordingTime(0);
            if (timerRef.current) {
              clearInterval(timerRef.current);
              timerRef.current = null;
            }
          };

          recognition.onend = () => {
            if (!isCurrentSession(session)) return;
            speechRecognitionRef.current = null;
            setIsProcessing(false);
            setIsStarting(false);
            busyRef.current = false;
            setIsRecording(false);
            setRecordingTime(0);
            if (timerRef.current) {
              clearInterval(timerRef.current);
              timerRef.current = null;
            }
          };

          speechRecognitionRef.current = recognition;
          recognition.start();
          return;
        }
      }

      // Use MediaRecorder for server-side ASR
      // Request microphone permission
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!isCurrentSession(session)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;

      // Create MediaRecorder
      const mediaRecorder = new MediaRecorder(stream, {
        mimeType: 'audio/webm',
      });

      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        if (isCurrentSession(session) && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        // Stop all audio tracks
        stream.getTracks().forEach((track) => track.stop());
        if (!isCurrentSession(session)) return;
        streamRef.current = null;
        mediaRecorderRef.current = null;
        clearRecordingTimer();
        setIsRecording(false);

        // Merge audio chunks
        const audioBlob = new Blob(audioChunksRef.current, {
          type: 'audio/webm',
        });

        // Send to server for transcription
        await transcribeAudio(audioBlob, session);
      };

      // Start recording
      mediaRecorder.start();
      setIsStarting(false);
      setIsRecording(true);
      setRecordingTime(0);

      // Start timer
      timerRef.current = setInterval(() => {
        setRecordingTime((prev) => prev + 1);
      }, 1000);
    } catch (error) {
      if (!isCurrentSession(session)) return;
      releaseResources();
      setIsStarting(false);
      setIsRecording(false);
      setIsProcessing(false);
      log.error('Failed to start recording:', error);
      const denied = error instanceof DOMException && error.name === 'NotAllowedError';
      onError?.(tRef.current(denied ? 'voice.error.microphoneDenied' : 'voice.error.noMicrophone'));
    }
  }, [
    onTranscription,
    onError,
    transcribeAudio,
    continuous,
    locale,
    isCurrentSession,
    releaseResources,
    clearRecordingTimer,
  ]);

  // Explicit stop preserves the final transcription; cancellation discards it.
  const stopRecording = useCallback(() => {
    if (speechRecognitionRef.current) {
      setIsProcessing(true);
      speechRecognitionRef.current.stop();
      setIsStarting(false);
      setIsRecording(false);
      clearRecordingTimer();
      return;
    }
    const mediaRecorder = mediaRecorderRef.current;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      setIsRecording(false);
      setIsProcessing(true);
      clearRecordingTimer();
    }
  }, [clearRecordingTimer]);

  const cancelRecording = useCallback(() => {
    sessionRef.current += 1;
    releaseResources();
    if (mountedRef.current) {
      setIsStarting(false);
      setIsRecording(false);
      setIsProcessing(false);
      setRecordingTime(0);
    }
  }, [releaseResources]);

  return {
    isStarting,
    isRecording,
    isProcessing,
    recordingTime,
    startRecording,
    stopRecording,
    cancelRecording,
  };
}
