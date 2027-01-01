'use client';

import { useState, useRef, useEffect } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useI18n } from '@/lib/hooks/use-i18n';
import { resolveASRLanguage, useSettingsStore } from '@/lib/store/settings';
import { ASR_PROVIDERS } from '@/lib/audio/constants';
import type { ASRProviderId } from '@/lib/audio/types';
import { Mic, MicOff, Loader2 } from 'lucide-react';
import { createLogger } from '@/lib/logger';
import { transcribeRecording } from '@/lib/speech-client';
import { normalizeASRUploadAudio } from '@/lib/audio/wav-utils';
import { modelChange, modelRef } from '@/lib/model-settings/edit';
import { ProviderFailure, reportApply, rootUse, type ServicePanelProps } from './server-settings';
import { TestResult, type TestOutcome } from './service-panel';
import { SettingsGroup, SettingsRow } from './settings-layout';

const log = createLogger('ASRSettings');

/** Language names for the recognition language picker, in the UI language (codes as a fallback). */
function languageName(code: string, locale: string): string {
  if (code === 'auto') return code;
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * What belongs to the use of a speech recognition service: its model (the
 * workspace's, while it is in use), the language the user's speech input listens
 * for, and a recording trial on the server with the saved configuration.
 */
export function ASRSettings({ view, apply, entry }: ServicePanelProps) {
  const { t, locale } = useI18n();
  const localeRef = useRef(locale);
  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);

  const asrLanguage = useSettingsStore((state) => state.asrLanguage);
  const setASRLanguage = useSettingsStore((state) => state.setASRLanguage);

  const providerId = entry.registryId as ASRProviderId;
  const asrProvider = ASR_PROVIDERS[providerId as keyof typeof ASR_PROVIDERS];
  const isBrowser = providerId === 'browser-native';
  const use = rootUse(view, 'asr', entry.id);
  const languages = asrProvider?.supportedLanguages ?? [];
  const effectiveLanguage = resolveASRLanguage(providerId, asrLanguage, locale);
  const modelId = use.modelId || asrProvider?.defaultModelId;

  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [asrResult, setASRResult] = useState('');
  const [test, setTest] = useState<TestOutcome>({});
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);

  const canTest = isBrowser || !!entry.provider;

  const handleToggleASRRecording = async () => {
    if (isRecording) {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      setIsRecording(false);
      return;
    }
    setASRResult('');
    setTest({});

    if (isBrowser) {
      const SpeechRecognitionCtor =
        (window as unknown as Record<string, unknown>).SpeechRecognition ||
        (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
      if (!SpeechRecognitionCtor) {
        setTest({ ok: false, message: t('settings.asrNotSupported') });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Vendor-prefixed API without standard typings
      const recognition = new (SpeechRecognitionCtor as new () => any)();
      recognition.lang = effectiveLanguage;
      recognition.onresult = (event: {
        results: { [index: number]: { [index: number]: { transcript: string } } };
      }) => {
        setASRResult(event.results[0][0].transcript);
        setTest({ ok: true, message: t('settings.asrTestSuccess') });
      };
      recognition.onerror = (event: { error: string }) => {
        setTest({
          ok: false,
          message: (
            <ProviderFailure error={{ message: event.error }} fallback="settings.asrTestFailed" />
          ),
        });
      };
      recognition.onend = () => {
        setIsRecording(false);
      };
      recognition.start();
      setIsRecording(true);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;
      const audioChunks: Blob[] = [];
      mediaRecorder.ondataavailable = (event) => {
        audioChunks.push(event.data);
      };
      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        setIsProcessing(true);
        try {
          const audioBlob = new Blob(audioChunks, { type: 'audio/webm' });
          const uploadAudio = await normalizeASRUploadAudio(providerId, audioBlob, use.modelId);
          const { text } = await transcribeRecording(uploadAudio.blob, {
            fileName: uploadAudio.fileName,
            // The saved service is tested with the server's configuration of it.
            preview: { provider: entry.id, model: (use.inUse && use.modelId) || undefined },
            // Read now, not when the recording began: the interface language may have changed.
            language: resolveASRLanguage(
              providerId,
              useSettingsStore.getState().asrLanguage,
              localeRef.current,
            ),
          });
          if (text.trim()) {
            setASRResult(text);
            setTest({ ok: true, message: t('settings.asrTestSuccess') });
          } else {
            setTest({ ok: false, message: t('settings.asrNoTranscription') });
          }
        } catch (error) {
          log.error('ASR test failed:', error);
          setTest({
            ok: false,
            message: <ProviderFailure error={error} fallback="settings.asrTestFailed" />,
          });
        } finally {
          setIsProcessing(false);
        }
      };
      mediaRecorder.start();
      setIsRecording(true);
    } catch (error) {
      log.error('Failed to access microphone:', error);
      setTest({ ok: false, message: t('settings.microphoneAccessFailed') });
    }
  };

  return (
    <div className="space-y-6">
      {entry.state !== 'server-only' && (
        <SettingsGroup title={t('settings.testASR')}>
          {/* The workspace's speech recognition model while this service is in use. */}
          {use.inUse && asrProvider?.models?.length > 0 && (
            <SettingsRow label={t('settings.defaultModel')} field>
              <Select
                value={modelId}
                disabled={!use.slot || use.slot.locked}
                onValueChange={async (value) => {
                  if (!use.slot) return;
                  reportApply(
                    await apply(modelChange(use.slot, modelRef(entry.id, value)), view),
                    t,
                  );
                }}
              >
                <SelectTrigger className="w-full" aria-label={t('settings.defaultModel')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="settings-skin">
                  {asrProvider.models.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
          )}
          {/* The language the user's speech input listens for (kept per user). */}
          {languages.length > 0 && (
            <SettingsRow label={t('settings.asrLanguage')} field>
              <Select value={effectiveLanguage} onValueChange={setASRLanguage}>
                <SelectTrigger className="w-full" aria-label={t('settings.asrLanguage')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="settings-skin">
                  {languages.map((code) => (
                    <SelectItem key={code} value={code}>
                      {languageName(code, locale)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
          )}
          <SettingsRow field="wide" label={t('settings.testASR')}>
            <div className="w-full space-y-2 text-left">
              <div className="flex gap-2">
                <Input
                  value={asrResult}
                  readOnly
                  aria-label={t('settings.testASR')}
                  placeholder={t('settings.asrResultPlaceholder')}
                  className="min-w-0 flex-1"
                />
                <Button
                  variant="outline"
                  onClick={() => void handleToggleASRRecording()}
                  disabled={isProcessing || !canTest}
                >
                  {isProcessing ? (
                    <Loader2 className="animate-spin" />
                  ) : isRecording ? (
                    <MicOff />
                  ) : (
                    <Mic />
                  )}
                  {t(
                    isProcessing
                      ? 'settings.asrProcessing'
                      : isRecording
                        ? 'settings.stopRecording'
                        : 'settings.startRecording',
                  )}
                </Button>
              </div>
              <TestResult outcome={test} />
            </div>
          </SettingsRow>
        </SettingsGroup>
      )}
    </div>
  );
}
