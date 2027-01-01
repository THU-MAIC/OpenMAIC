'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useSettingsStore } from '@/lib/store/settings';
import { TTS_PROVIDERS, isQwenCloneVoice } from '@/lib/audio/constants';
import type { BuiltInTTSProviderId } from '@/lib/audio/types';
import { Volume2, Loader2 } from 'lucide-react';
import { createLogger } from '@/lib/logger';
import { useTTSPreview } from '@/lib/audio/use-tts-preview';
import { useAccountVoices } from '@/lib/audio/use-account-voices';
import { getVoxCPMProviderOptions } from '@/lib/audio/voxcpm-voices';
import { VOXCPM_TTS_PROVIDER_ID } from '@/lib/audio/voxcpm';
import { defaultVoiceFor, slotVoxCPMBackend } from '@/lib/audio/tts-selection';
import { useTTSSelectionFor } from '@/lib/audio/use-tts-selection';
import { modelCapabilities } from '@/lib/model-settings/capabilities';
import { entryConfigured } from '@/lib/model-settings/services';
import { QwenVoiceCloneManager, VoxCPMVoiceManager } from './tts-voice-managers';
import { AccountVoiceManager } from './account-voice-manager';
import { TTSSpeedField } from './tts-speed-field';
import { ProviderFailure, rootUse, type ServicePanelProps } from './server-settings';
import { TestResult, type TestOutcome } from './service-panel';
import { SettingsGroup, SettingsRow } from './settings-layout';

const log = createLogger('TTSSettings');

/**
 * What belongs to the user of a text-to-speech service: the narration speed, a
 * spoken trial on the server with the saved configuration, and the voices they make.
 * Its key and address are in the form above it.
 */
export function TTSSettings({ view, entry }: ServicePanelProps) {
  const { t, locale } = useI18n();

  const ttsSpeed = useSettingsStore((state) => state.ttsSpeed);
  const setTTSSpeed = useSettingsStore((state) => state.setTTSSpeed);

  const providerId = entry.registryId;
  const ttsProvider = TTS_PROVIDERS[providerId as BuiltInTTSProviderId];
  const isBrowser = providerId === 'browser-native-tts';
  const isVoxCPM = providerId === VOXCPM_TTS_PROVIDER_ID;
  const use = rootUse(view, 'tts', entry.id);
  const account = useAccountVoices(use.inUse && entryConfigured(entry));
  // The voice the test speaks with: the user's while this service is the
  // workspace's narration, else the service's own default.
  const capabilities = useMemo(() => modelCapabilities(view), [view]);
  const selection = useTTSSelectionFor(capabilities, account.voices);
  const effectiveVoice =
    use.inUse && selection
      ? selection.voice
      : defaultVoiceFor(providerId, use.modelId, entry.provider?.options, entry.provider?.voices);
  const cloneSpeedDisabled =
    providerId === 'qwen-tts' && isQwenCloneVoice(effectiveVoice, entry.provider?.voices);
  const configured = entry.state === 'deployment' || entry.state === 'workspace' || isBrowser;
  const [testText, setTestText] = useState(t('settings.ttsTestTextDefault'));
  const [test, setTest] = useState<TestOutcome>({});
  const { previewing: testingTTS, previewingVoiceId, startPreview, stopPreview } = useTTSPreview();
  const previewRequest = useRef(0);

  // Keep the sample text in sync with locale changes.
  useEffect(() => {
    setTestText(t('settings.ttsTestTextDefault'));
  }, [t]);

  useEffect(() => {
    setTest({});
    const cancel = () => {
      previewRequest.current += 1;
      stopPreview();
    };
    const onOwnerChange = () => {
      cancel();
      setTest({});
    };
    window.addEventListener('auth-change', onOwnerChange);
    return () => {
      window.removeEventListener('auth-change', onOwnerChange);
      cancel();
    };
  }, [entry.id, view.revision, stopPreview]);

  const handleTestTTS = async (voice = effectiveVoice) => {
    const request = ++previewRequest.current;
    if (previewingVoiceId === voice) {
      stopPreview();
      setTest({});
      return;
    }
    if (!testText.trim()) return;
    setTest({});
    try {
      const providerOptions = isVoxCPM
        ? await getVoxCPMProviderOptions(voice, {
            role: 'teacher',
            locale,
            backend: slotVoxCPMBackend(capabilities.tts),
          })
        : undefined;
      if (request !== previewRequest.current) return;
      await startPreview({
        text: testText,
        providerId,
        voice,
        speed: ttsSpeed,
        providerOptions,
        // The service as the server saved it, not necessarily the one in use.
        ...(isBrowser
          ? {}
          : { previewProvider: entry.id, ...(use.modelId ? { previewModel: use.modelId } : {}) }),
      });
      // First synthesis can activate a clone even if the user stopped playback.
      if (
        ttsProvider?.supportsAccountVoices &&
        entry.state === 'workspace' &&
        !entry.provider?.voices?.length &&
        !account.voices.some((listed) => listed.id === voice)
      )
        void account.refresh();
      if (request !== previewRequest.current) return;
      setTest({ ok: true, message: t('settings.ttsTestSuccess') });
    } catch (error) {
      if (request !== previewRequest.current) return;
      log.error('TTS test failed:', error);
      setTest({
        ok: false,
        message: <ProviderFailure error={error} fallback="settings.ttsTestFailed" />,
      });
    }
  };

  return (
    <div className="space-y-6">
      {entry.state !== 'server-only' && (
        <SettingsGroup
          title={t('settings.testTTS')}
          // The browser's own speech makes no audio files, so the editor's
          // timeline (preview, regenerate, voice all lines) cannot use it.
          note={isBrowser && t('settings.ttsBrowserNativeTimelineNotice')}
        >
          <TTSSpeedField
            provider={ttsProvider}
            speed={ttsSpeed}
            cloneVoiceLocked={cloneSpeedDisabled}
            onSpeedChange={setTTSSpeed}
          />
          <SettingsRow field="wide" label={t('settings.testTTS')} htmlFor="tts-test-text">
            <div className="w-full space-y-2 text-left">
              <div className="flex items-center gap-2">
                <Input
                  id="tts-test-text"
                  placeholder={t('settings.ttsTestTextPlaceholder')}
                  value={testText}
                  onChange={(e) => setTestText(e.target.value)}
                  className="min-w-0 flex-1"
                />
                <Button
                  variant="outline"
                  data-testid="tts-test"
                  onClick={() => void handleTestTTS()}
                  disabled={testingTTS || !testText.trim() || !configured}
                >
                  {testingTTS ? <Loader2 className="animate-spin" /> : <Volume2 />}
                  {t('settings.voxcpmPreviewVoice')}
                </Button>
              </div>
              <TestResult outcome={test} />
            </div>
          </SettingsRow>
        </SettingsGroup>
      )}

      {/* The voices a user makes: for the workspace's narration service. */}
      {isVoxCPM && use.inUse && <VoxCPMVoiceManager />}
      {providerId === 'qwen-tts' && use.inUse && (
        <QwenVoiceCloneManager cloneTarget={entry.provider?.cloneTarget} />
      )}
      {(providerId === 'minimax-tts' || providerId === 'elevenlabs-tts') &&
        use.inUse &&
        entryConfigured(entry) && (
          <AccountVoiceManager
            providerId={providerId}
            key={JSON.stringify([entry.id, view.revision])}
            serviceId={entry.id}
            settingsRevision={view.revision ?? 0}
            account={account}
            personalKey={entry.state === 'workspace'}
            selectedVoice={effectiveVoice}
            configuredVoices={entry.provider?.voices}
            onPreview={handleTestTTS}
            previewingVoiceId={previewingVoiceId}
            canPreview={!!testText.trim()}
          />
        )}
    </div>
  );
}
