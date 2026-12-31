'use client';

import { Redo2, Undo2 } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useCourseHistory } from '@/lib/edit/use-course-history';
import { COURSE_TOOLBAR_ICON } from '@/components/workbench/CourseToolbar';
import { CourseIssuesPill } from '@/components/edit/CourseIssues';

/**
 * The editing tools for a host that hides the CommandBar and offers its own
 * header (the workbench's classroom pane): undo/redo, then the course issues
 * count while there are any. Portalled there by `EditShell`.
 */
export function HeaderHistoryControls() {
  const { t } = useI18n();
  const history = useCourseHistory();
  return (
    <>
      <button
        type="button"
        data-testid="workbench-undo"
        disabled={!history.canUndo}
        onClick={history.undo}
        aria-label={t('edit.undo')}
        title={t('edit.undo')}
        className={COURSE_TOOLBAR_ICON}
      >
        <Undo2 className="size-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-testid="workbench-redo"
        disabled={!history.canRedo}
        onClick={history.redo}
        aria-label={t('edit.redo')}
        title={t('edit.redo')}
        className={COURSE_TOOLBAR_ICON}
      >
        <Redo2 className="size-4" aria-hidden="true" />
      </button>
      <CourseIssuesPill />
    </>
  );
}
