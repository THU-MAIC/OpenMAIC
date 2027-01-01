'use client';

/**
 * A save the server REFUSED (not one that merely failed to arrive) is said
 * out loud, once per course: the editor otherwise looks as if the edit landed,
 * and it is gone on the next load. A refusal is final — retrying will not
 * change who owns the course — so the message says why rather than "try again".
 *
 * Loaded lazily by the stage store (`lib/store/stage.ts`), so the store's own
 * import graph stays free of the toast and the translations.
 */

import { toast } from 'sonner';
import i18n from '@/lib/i18n/config';
import { isCourseOfAnother } from '@/lib/workbench/stage-freshness';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const noticed = new Set<string>();

/** Whether the server refused the save for permissions or conflicting progress. */
export async function isRefusedSave(stageId: string, error: unknown): Promise<boolean> {
  if (!(error instanceof RuntimeApiError)) return false;
  if (error.code === 'PBL_HISTORY_CONFLICT') return true;
  if (error.status === 401 || error.status === 403) return true;
  return error.status === 404 && (await isCourseOfAnother(stageId));
}

export async function noticeRefusedSave(stageId: string, error: unknown): Promise<void> {
  if (noticed.has(stageId) || !(await isRefusedSave(stageId, error)) || noticed.has(stageId)) {
    return;
  }
  noticed.add(stageId);
  const conflict = error instanceof RuntimeApiError && error.code === 'PBL_HISTORY_CONFLICT';
  toast.error(i18n.t(conflict ? 'pbl.v2.guidedHistoryConflict' : 'classroom.saveRefused'));
}
