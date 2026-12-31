/**
 * A save the server refuses (a course the viewer does not own) is said out
 * loud, once per course, instead of looking as if the edit landed.
 */
import { describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/i18n/config', () => ({ default: { t: (key: string) => key } }));

const isCourseOfAnother = vi.hoisted(() => vi.fn(async (id: string) => id === 'theirs'));
vi.mock('@/lib/workbench/stage-freshness', () => ({ isCourseOfAnother }));

import { isRefusedSave, noticeRefusedSave } from '@/lib/store/save-refusal-notice';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

describe('a refused save', () => {
  it.each([
    ['course', new RuntimeApiError(403, 'FORBIDDEN', 'no'), true],
    ['course', new RuntimeApiError(401, 'UNAUTHENTICATED', 'no'), true],
    ['theirs', new RuntimeApiError(404, 'NOT_FOUND', 'no'), true],
    ['deleted', new RuntimeApiError(404, 'NOT_FOUND', 'no'), false],
    ['theirs', new RuntimeApiError(503, 'UNAVAILABLE', 'down'), false],
    ['theirs', new Error('offline'), false],
  ])('of %s after %o: %s', async (stageId, error, refused) => {
    expect(await isRefusedSave(stageId, error)).toBe(refused);
  });

  it('is said once per course', async () => {
    const refused = new RuntimeApiError(403, 'FORBIDDEN', 'no');
    await Promise.all([
      noticeRefusedSave('stage-a', refused),
      noticeRefusedSave('stage-a', refused),
    ]);
    await noticeRefusedSave('stage-b', new Error('offline'));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith('classroom.saveRefused');
    await noticeRefusedSave('stage-b', refused);
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  it('explains a blocked history handoff without calling it a permission problem', async () => {
    await noticeRefusedSave(
      'old-project',
      new RuntimeApiError(409, 'PBL_HISTORY_CONFLICT', 'conflict'),
    );
    expect(toastError).toHaveBeenLastCalledWith('pbl.v2.guidedHistoryConflict');
  });
});
