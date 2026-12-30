'use client';

/**
 * The settings of a video export, its progress, and the course's last video as
 * long as the server keeps it. The server makes the video, so the page may be
 * closed meanwhile. The render service also gives the Hyperframes project the
 * video is made from, for those who render or change it themselves.
 */
import { Download, Film, Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { Switch } from '@/components/ui/switch';
import { cancelExport, progressText, saveExport } from '@/lib/export/export-course';
import { useI18n } from '@/lib/hooks/use-i18n';
import { setVideoOptions, useCourseExports } from '@/lib/store/course-exports';
import { useStageStore } from '@/lib/store/stage';
import { cn } from '@/lib/utils';
import type { StartExportBody } from '@/runtime/contract/generated/sdk';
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
  onExport,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onExport: (body: StartExportBody) => void;
}) {
  const { t, locale } = useI18n();
  const courseId = useStageStore((s) => s.stage?.id);
  const { video, videoAvailable, videos, videoOptions } = useCourseExports();
  const { resolution, fps, quality, burnInSubtitles } = videoOptions;
  const busy = video !== null;
  const job = video?.job;
  const otherCourse = job && job.courseId !== courseId;
  const percent = Math.round((job?.progress ?? 0) * 100);
  const ready = videos.find((other) => other.courseId === courseId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-md"
        // While a video is made, the first enabled control is Cancel.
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
          {videoAvailable && (
            <>
              <OptionRow
                label={t('export.videoResolution')}
                options={RESOLUTIONS}
                value={resolution}
                onChange={(resolution) => setVideoOptions({ resolution })}
                format={(r) => (r === '4k' ? '4K' : r)}
                disabled={busy}
              />
              <OptionRow
                label={t('export.videoFps')}
                options={VIDEO_FPS}
                value={fps}
                onChange={(fps) => setVideoOptions({ fps })}
                disabled={busy}
              />
              <OptionRow
                label={t('export.videoQuality')}
                options={VIDEO_QUALITIES}
                value={quality}
                onChange={(quality) => setVideoOptions({ quality })}
                format={(q) => t(`export.videoQuality_${q}`)}
                disabled={busy}
              />
              <label className="border-t border-gray-200 dark:border-gray-700 pt-3 flex items-center justify-between gap-3">
                <span>
                  <span className="block text-sm">{t('export.videoBurnSubtitles')}</span>
                  <span className="block text-[11px] text-gray-400 dark:text-gray-500">
                    {t('export.videoBurnSubtitlesDesc')}
                  </span>
                </span>
                <Switch
                  checked={burnInSubtitles}
                  onCheckedChange={(burnInSubtitles) => setVideoOptions({ burnInSubtitles })}
                  disabled={busy}
                />
              </label>
            </>
          )}

          {otherCourse && (
            <div className="text-xs text-muted-foreground" role="status">
              {t('export.error.active')}
            </div>
          )}
          {busy && !otherCourse && (
            <div>
              {percent > 0 && <Progress value={percent} />}
              <div className="mt-1 text-[11px] text-gray-400 dark:text-gray-500" role="status">
                {percent === 0
                  ? job
                    ? progressText(job, t)
                    : t('export.exporting')
                  : video.etaMs != null
                    ? t('export.videoProgressWithEta', {
                        percent,
                        remaining: formatRemaining(video.etaMs, t),
                      })
                    : t('export.videoProgress', { percent })}
              </div>
              {job && (
                <div className="mt-2 flex items-start justify-between gap-3 text-xs text-muted-foreground">
                  <span>{t('export.videoKeepsRendering')}</span>
                  <button
                    onClick={() => cancelExport(job.id)}
                    className="shrink-0 underline underline-offset-2 hover:text-foreground"
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              )}
            </div>
          )}

          {ready && !busy && (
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
                onClick={() => saveExport(ready)}
                className="shrink-0 flex items-center gap-1.5 text-sm text-primary hover:underline underline-offset-2"
              >
                <Download className="w-3.5 h-3.5" />
                {t('export.videoDownloadMp4')}
              </button>
            </div>
          )}

          {videoAvailable && (
            <div className="border-t border-gray-200 dark:border-gray-700 pt-3 flex flex-col gap-1.5">
              <button
                onClick={() => onExport({ format: 'video', ...videoOptions })}
                disabled={busy}
                className="w-full px-2 py-2 text-sm rounded-md bg-primary text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {busy && !otherCourse && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {t('export.videoExportMp4')}
              </button>
              <button
                onClick={() => onExport({ format: 'video-project', ...videoOptions })}
                disabled={busy}
                className="w-full px-2 py-2 text-sm rounded-md border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
              >
                {t('export.videoExportProject')}
              </button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
