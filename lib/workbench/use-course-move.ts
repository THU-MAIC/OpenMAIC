'use client';

import { toast } from 'sonner';

import { useI18n } from '@/lib/hooks/use-i18n';
import { useWorkbenchShellExtensions } from './shell-extensions';

/**
 * Move a course once the host agrees (`beforeMoveCourse`), for My courses and
 * the classic home. `move` is not called before that, so nothing on screen
 * changes and a refusal has nothing to undo.
 */
export function useCourseMove(
  folders: readonly { readonly id: string; readonly name: string }[],
  move: (courseId: string, folderId: string | undefined) => Promise<void> | void,
) {
  const { t } = useI18n();
  const { beforeMoveCourse } = useWorkbenchShellExtensions();
  return async (
    course: { readonly id: string; readonly name: string; readonly folderId?: string },
    folderId: string | undefined,
  ): Promise<void> => {
    if (beforeMoveCourse && course.folderId !== folderId) {
      const to = folders.find((folder) => folder.id === folderId);
      try {
        const agreed = await beforeMoveCourse(
          { id: course.id, name: course.name },
          to && { id: to.id, name: to.name },
        );
        if (!agreed) return;
      } catch {
        toast.error(t('classroom.moveFailed'));
        return;
      }
    }
    await move(course.id, folderId);
  };
}
