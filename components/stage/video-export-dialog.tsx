'use client';

/**
 * Video-export dialog — a centered modal for configuring and running a
 * classroom → video export.
 *
 * Replaces the cramped dropdown section (`video-export-menu.tsx`): parameters
 * (resolution / fps / quality / subtitles) get room to group, and the modal has
 * a stable lifecycle so a multi-minute render's progress, ETA, and result stay
 * visible instead of vanishing when a dropdown loses focus.
 *
 * Two render paths share one project ZIP:
 * - **Render MP4** (when the render service is configured) — uploads the ZIP,
 *   follows the job on the server, downloads the MP4. Exposes fps / quality +
 *   live progress. The page may be closed once the job is queued: the dialog
 *   offers the finished video as long as the server keeps it.
 * - **Download ZIP** — the always-available degrade path (local CLI rendering).
 *
 * Subtitles are burned in only when toggled on (default off, #867 item 2); the
 * "Download subtitles" button always yields an SRT the user can add in an editor.
 */
import { useEffect, useState } from 'react';
import { Film, Loader2, Download } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useStageStore } from '@/lib/store/stage';
import { cn } from '@/lib/utils';
import { useExportVideo } from '@/lib/video-export-app/use-export-video';
import { useRenderVideo } from '@/lib/video-export-app/use-render-video';
import { downloadRender } from '@/lib/store/video-render';
import { useDownloadSubtitles } from '@/lib/video-export-app/use-download-subtitles';
import {
  VIDEO_FPS,
  VIDEO_QUALITIES,
  VIDEO_RESOLUTIONS,
  type VideoResolution,
} from '@/lib/video-export-app/export-options';

const RESOLUTIONS = Object.keys(VIDEO_RESOLUTIONS) as VideoResolution[];

/** Format an ETA (ms) as a short localized "about X min Y sec" / "about Y sec". */
function formatRemaining(
  ms: number,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? t('export.videoEtaMinSec', { min, sec }) : t('export.videoEtaSec', { sec });
}

/** A row of mutually-exclusive small pill buttons. */
function OptionRow<T extends string | number>({
  label,
  options,
  value,
  onChange,
  format,
  disabled,
}: {
  label: string;
  options: readonly T[];
  value: T;
  onChange: (v: T) => void;
  format?: (v: T) => string;
  disabled?: boolean;
}) {
  return (
    <div>
      <div className="text-[11px] text-gray-400 dark:text-gray-500 mb-1">{label}</div>
      <div className="flex gap-1.5">
        {options.map((opt) => (
          <button
            key={String(opt)}
            onClick={() => onChange(opt)}
            disabled={disabled}
            className={cn(
              'flex-1 px-2 py-1.5 text-xs rounded-md border transition-colors disabled:opacity-50',
              opt === value
                ? 'border-primary bg-primary/10 text-primary'
                : 'border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700',
            )}
          >
            {format ? format(opt) : String(opt)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function VideoExportDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const courseId = useStageStore((s) => s.stage?.id);
  const { exporting: isExportingVideo, exportVideo } = useExportVideo();
  const {
    rendering,
    status,
    percent,
    etaMs,
    queuePosition,
    options,
    setOptions,
    renderVideo,
    refresh,
    ready,
    cancel,
  } = useRenderVideo();
  const { downloading, downloadSubtitles } = useDownloadSubtitles();
  const { resolution, fps, quality, burnInSubtitles } = options;
  // undefined = unknown (still probing); true/false = capability answer.
  const [serviceEnabled, setServiceEnabled] = useState<boolean | undefined>(undefined);
  const [accepting, setAccepting] = useState<boolean | undefined>(undefined);
  const [checking, setChecking] = useState(true);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const [previousOpen, setPreviousOpen] = useState(open);
  // Reopening must not briefly enable MP4 using the last opening's answer.
  if (previousOpen !== open) {
    setPreviousOpen(open);
    if (open) setChecking(true);
  }

  useEffect(() => {
    if (!open) return;
    let active = true;
    const controller = new AbortController();
    refresh(controller.signal)
      .then(({ available, accepting }) => {
        if (!active) return;
        setServiceEnabled(available);
        setAccepting(accepting);
      })
      .catch(() => {
        if (active) setServiceEnabled(false);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, probeAttempt, refresh]);

  // Any in-flight export operation (ZIP build, in-app render, or subtitle
  // download) blocks the others — they share one compile/store critical section.
  const busy = isExportingVideo || rendering || downloading;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-md"
        // While a render runs, the first enabled control is Cancel.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Film className="w-4 h-4 text-gray-400 shrink-0" />
            {t('export.video')}
          </DialogTitle>
          <DialogDescription>{t('export.videoDesc')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {/* Output settings */}
          <OptionRow
            label={t('export.videoResolution')}
            options={RESOLUTIONS}
            value={resolution}
            onChange={(resolution) => setOptions({ resolution })}
            format={(r) => (r === '4k' ? '4K' : r)}
            disabled={busy}
          />
          {serviceEnabled && (
            <>
              <OptionRow
                label={t('export.videoFps')}
                options={VIDEO_FPS}
                value={fps}
                onChange={(fps) => setOptions({ fps })}
                disabled={busy}
              />
              <OptionRow
                label={t('export.videoQuality')}
                options={VIDEO_QUALITIES}
                value={quality}
                onChange={(quality) => setOptions({ quality })}
                format={(q) => t(`export.videoQuality_${q}`)}
                disabled={busy}
              />
            </>
          )}

          {/* Subtitles */}
          <div className="border-t border-gray-200 dark:border-gray-700 pt-3 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm">{t('export.videoBurnSubtitles')}</div>
                <div className="text-[11px] text-gray-400 dark:text-gray-500">
                  {t('export.videoBurnSubtitlesDesc')}
                </div>
              </div>
              <Switch
                checked={burnInSubtitles}
                onCheckedChange={(burnInSubtitles) => setOptions({ burnInSubtitles })}
                disabled={busy}
              />
            </div>
            <button
              onClick={() => downloadSubtitles('srt')}
              disabled={busy || downloading}
              className="w-full px-2 py-1.5 text-xs rounded-md border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
            >
              {downloading ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Download className="w-3 h-3" />
              )}
              {t('export.videoDownloadSubtitles')}
            </button>
          </div>

          {/* Progress */}
          {(rendering || status === 'queued' || status === 'uploading') && (
            <div>
              {status === 'queued' ? (
                <div className="mt-1 text-[11px] text-gray-400 dark:text-gray-500" role="status">
                  {queuePosition != null
                    ? t('export.videoQueuePosition', { position: queuePosition + 1 })
                    : t('export.videoQueued')}
                </div>
              ) : status === 'uploading' || status === 'compiling' ? (
                <div className="mt-1 text-[11px] text-gray-400 dark:text-gray-500">
                  {t(status === 'uploading' ? 'export.videoUploading' : 'export.videoCompiling')}
                </div>
              ) : (
                <>
                  <Progress value={percent} />
                  <div className="mt-1 text-[11px] text-gray-400 dark:text-gray-500">
                    {percent === 0
                      ? t('export.videoRendering')
                      : etaMs != null
                        ? t('export.videoProgressWithEta', {
                            percent,
                            remaining: formatRemaining(etaMs, t),
                          })
                        : t('export.videoProgress', { percent })}
                  </div>
                </>
              )}
              {cancel && (
                <div className="mt-2 flex items-start justify-between gap-3 text-xs text-muted-foreground">
                  <span>{status !== 'uploading' && t('export.videoKeepsRendering')}</span>
                  <button
                    onClick={cancel}
                    className="shrink-0 underline underline-offset-2 hover:text-foreground"
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* The last video, while the server keeps it */}
          {ready && ready.courseId === courseId && !rendering && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-gray-200 dark:border-gray-700 px-3 py-2">
              <div className="min-w-0">
                <div className="truncate text-sm" title={ready.name}>
                  {ready.name}
                </div>
                {ready.expiresAt && (
                  <div className="text-[11px] text-gray-400 dark:text-gray-500">
                    {t('export.videoAvailableUntil', {
                      time: new Date(ready.expiresAt).toLocaleTimeString(locale, {
                        hour: '2-digit',
                        minute: '2-digit',
                      }),
                    })}
                  </div>
                )}
              </div>
              <button
                onClick={() => downloadRender(ready)}
                className="shrink-0 flex items-center gap-1.5 text-sm text-primary hover:underline underline-offset-2"
              >
                <Download className="w-3.5 h-3.5" />
                {t('export.videoDownloadMp4')}
              </button>
            </div>
          )}

          {/* Actions */}
          <div className="border-t border-gray-200 dark:border-gray-700 pt-3 flex flex-col gap-1.5">
            {serviceEnabled && (
              <button
                onClick={() => renderVideo()}
                disabled={busy || checking || accepting === false}
                className="w-full px-2 py-2 text-sm rounded-md bg-primary text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {rendering && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {t('export.videoRenderMp4')}
              </button>
            )}
            {serviceEnabled && accepting === false && !rendering && (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span role="status">{t('export.videoQueueBusy')}</span>
                <button
                  onClick={() => {
                    setChecking(true);
                    setProbeAttempt((attempt) => attempt + 1);
                  }}
                  disabled={checking || busy}
                  className="shrink-0 underline underline-offset-2 disabled:opacity-50"
                >
                  {checking ? t('export.videoCheckingQueue') : t('export.videoRecheckQueue')}
                </button>
              </div>
            )}
            <button
              onClick={() => exportVideo(resolution, burnInSubtitles)}
              disabled={busy}
              className="w-full px-2 py-2 text-sm rounded-md border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
            >
              {isExportingVideo && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {t('export.videoDownloadZip')}
            </button>
            {serviceEnabled === false && (
              <div className="text-[11px] text-gray-400 dark:text-gray-500">
                {t('export.videoServiceHint')}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
