import { isScriptExportReady } from '@/lib/export/use-export-script';
import type { MediaTask } from '@/lib/store/media-generation';

/**
 * Whether a course can be exported as video. Same gate as the other exports,
 * except that generating videos do not hold it: the video export leaves out a
 * clip that is not there yet and says so.
 */
export function isVideoExportReady(
  stageState: Parameters<typeof isScriptExportReady>[0],
  mediaTasks: Record<string, Pick<MediaTask, 'status' | 'type'>>,
): boolean {
  return isScriptExportReady(
    stageState,
    Object.fromEntries(Object.entries(mediaTasks).filter(([, task]) => task.type !== 'video')),
  );
}
