'use client';

import { useI18n } from '@/lib/hooks/use-i18n';
import type { TTSProviderConfig } from '@/lib/audio/types';

import { SettingsRow } from './settings-layout';

interface TTSSpeedFieldProps {
  provider?: Pick<TTSProviderConfig, 'speedRange' | 'supportsSpeed'>;
  speed: number;
  /** A Qwen cloned voice always synthesizes at 1×. */
  cloneVoiceLocked?: boolean;
  onSpeedChange: (speed: number) => void;
}

export function TTSSpeedField({
  provider,
  speed,
  cloneVoiceLocked = false,
  onSpeedChange,
}: TTSSpeedFieldProps) {
  const { t } = useI18n();
  const speedUnsupported = provider?.supportsSpeed === false;
  const disabled = cloneVoiceLocked || speedUnsupported;

  return (
    <SettingsRow
      label={t('settings.ttsSpeed')}
      field="wide"
      note={
        cloneVoiceLocked
          ? t('settings.qwenCloneSpeedHint')
          : speedUnsupported && t('settings.ttsSpeedUnsupported')
      }
    >
      <input
        aria-label={t('settings.ttsSpeed')}
        type="range"
        min={provider?.speedRange?.min ?? 0.5}
        max={provider?.speedRange?.max ?? 2}
        step={0.05}
        value={disabled ? 1 : speed}
        disabled={disabled}
        onChange={(event) => onSpeedChange(Number(event.target.value))}
        className="min-w-0 flex-1 accent-primary dark:[color-scheme:dark] disabled:cursor-not-allowed disabled:opacity-50"
      />
      <span className="w-12 shrink-0 text-right text-sm tabular-nums">
        {disabled ? '1×' : `${speed.toFixed(2)}×`}
      </span>
    </SettingsRow>
  );
}
