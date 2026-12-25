'use client';

import { placeCompanionVolume } from './companion-volume';
import { NarrationRetryButton } from './narration-retry-button';
import { LoaderCircle, Pause, Play } from 'lucide-react';
import { VolumeControl } from '@/components/canvas/volume-control';
import { useI18n } from '@/lib/hooks/use-i18n';
import { PLAYBACK_SPEEDS, useSettingsStore } from '@/lib/store/settings';

export function AssistantAudioControls({
  playing,
  paused,
  onPause,
  onRetry,
  retrying,
  side,
}: {
  side?: 'left' | 'right';
  playing?: boolean;
  retrying?: boolean;
  paused?: boolean;
  onPause?: () => void;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const muted = useSettingsStore((s) => s.ttsMuted);
  const volume = useSettingsStore((s) => s.ttsVolume);
  const speed = useSettingsStore((s) => s.playbackSpeed);
  const setMuted = useSettingsStore((s) => s.setTTSMuted);
  const setVolume = useSettingsStore((s) => s.setTTSVolume);
  const setSpeed = useSettingsStore((s) => s.setPlaybackSpeed);
  const button = 'flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-muted';
  return (
    <>
      {!side && (
        <span className="sr-only" role="status">
          {onRetry && t('pblV3.assistant.narrationFailed')}
        </span>
      )}
      {retrying && (
        <span
          role="status"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground"
          title={t('pblV3.assistant.retryingSpeech')}
        >
          <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />
          <span className="sr-only">{t('pblV3.assistant.retryingSpeech')}</span>
        </span>
      )}
      {onRetry ? (
        <NarrationRetryButton onRetry={onRetry} />
      ) : playing && onPause ? (
        <button
          type="button"
          className={`${button} pbl-orbit-play`}
          onClick={onPause}
          aria-label={t(paused ? 'pblV3.assistant.resume' : 'pblV3.assistant.pause')}
          title={t(paused ? 'pblV3.assistant.resume' : 'pblV3.assistant.pause')}
        >
          {paused ? <Play size={15} /> : <Pause size={15} />}
        </button>
      ) : null}
      <span data-testid="pbl-companion-mute" className="pbl-orbit-volume">
        <VolumeControl
          muted={muted}
          buttonLabel={t(muted ? 'mobileClassroom.playSound' : 'mobileClassroom.mute')}
          volume={volume}
          onToggleMute={() => setMuted(!muted)}
          onVolumeChange={setVolume}
          buttonClassName={button}
          iconClassName="size-4"
          side={side ? 'top' : 'left'}
          positionPopover={side ? placeCompanionVolume : undefined}
        />
      </span>
      <button
        type="button"
        data-testid="pbl-companion-speed"
        className={`${button} pbl-orbit-speed text-xs tabular-nums`}
        aria-label={t('pblV3.board.speed', { speed })}
        title={t('pblV3.board.speed', { speed })}
        onClick={() =>
          setSpeed(PLAYBACK_SPEEDS[(PLAYBACK_SPEEDS.indexOf(speed) + 1) % PLAYBACK_SPEEDS.length])
        }
      >
        {speed}×
      </button>
    </>
  );
}
