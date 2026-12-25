import { toast } from 'sonner';
import type { BuildExportZipResult } from './build-export-zip';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Tell the user what a finished export had to leave out. */
export function warnAboutExportGaps(
  t: Translate,
  {
    skippedVideoCount,
    missingCount,
    errorCount,
  }: Pick<BuildExportZipResult, 'skippedVideoCount' | 'missingCount' | 'errorCount'>,
): void {
  if (skippedVideoCount > 0) {
    toast.warning(t('export.videoSkippedClips', { count: skippedVideoCount }));
  }
  if (missingCount > 0 || errorCount > 0) {
    toast.warning(t('export.videoWarnings', { assets: missingCount, diagnostics: errorCount }));
  }
}
