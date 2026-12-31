'use client';

import { ArrowLeft, Redo2, Undo2 } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import type { EditorCommand } from '@/lib/edit/scene-editor-surface';
import { useCourseHistory } from '@/lib/edit/use-course-history';
import { classroomExitLabelKey, exitClassroom } from '@/lib/workbench/classroom-exit';
import { useClassroomExitHref } from '@/lib/workbench/shell-extensions';
import { COURSE_TOOLBAR_ICON } from '@/components/workbench/CourseToolbar';
import { CourseIssuesPill } from '@/components/edit/CourseIssues';

interface CommandBarProps {
  readonly title: string;
  readonly commands?: readonly EditorCommand[];
  /**
   * Right-edge slot owned by Stage. In Pro mode it carries the
   * HeaderControls (settings pill, the More menu and the edit control) since
   * Stage Header is unmounted to keep top chrome to a single bar.
   */
  readonly trailing?: ReactNode;
}

/**
 * Top bar of the Pro mode chrome. Undo/redo (then the course issues count
 * while there are any) + title on the left, insert primitives in the center,
 * surface commands on the right. Undo and redo walk the whole course's
 * timeline, so they are there for every scene type; the surface's commands
 * are optional.
 *
 * Exiting Pro mode is handled by the global Pro Switch in the playback
 * Header (which stays mounted above this bar) — Pro mode is a toggle,
 * not a one-way state, so we deliberately do *not* place a "Done" pill
 * here that would compete with the Switch's affordance.
 */
export function CommandBar({ title, commands, trailing }: CommandBarProps) {
  const { t } = useI18n();
  const history = useCourseHistory();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const exitHref = useClassroomExitHref();
  const exitLabel = t(classroomExitLabelKey(searchParams, exitHref));

  return (
    <header className="flex h-20 shrink-0 items-center gap-3 border-b border-zinc-200/60 px-8 dark:border-zinc-800/60">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {/* Classroom exit mirrors playback Header's leftmost button so the
            user has the same global-out affordance across standalone modes. */}
        <IconButton
          title={exitLabel}
          aria-label={exitLabel}
          onClick={() => exitClassroom(navigate, searchParams, exitHref)}
        >
          <ArrowLeft className="h-4 w-4" />
        </IconButton>
        <IconButton
          title={t('edit.undo')}
          aria-label={t('edit.undo')}
          data-testid="edit-undo"
          disabled={!history.canUndo}
          onClick={history.undo}
        >
          <Undo2 className="h-4 w-4" />
        </IconButton>
        <IconButton
          title={t('edit.redo')}
          aria-label={t('edit.redo')}
          data-testid="edit-redo"
          disabled={!history.canRedo}
          onClick={history.redo}
        >
          <Redo2 className="h-4 w-4" />
        </IconButton>
        <CourseIssuesPill />
        <span
          className={cn('ml-2 truncate text-sm font-semibold text-zinc-700 dark:text-zinc-200')}
          title={title}
        >
          {title}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-4">
        {commands && commands.length > 0 && (
          <div className="flex shrink-0 items-center gap-1">
            {commands.map((command) => (
              <IconButton
                key={command.id}
                title={command.tooltip ?? command.label}
                disabled={command.disabled}
                onClick={command.onInvoke}
              >
                {command.icon ?? <span className="px-1 text-xs">{command.label}</span>}
              </IconButton>
            ))}
          </div>
        )}
        {trailing}
      </div>
    </header>
  );
}

function IconButton({
  title,
  children,
  ...props
}: React.ComponentProps<typeof Button> & { readonly title: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-sm" variant="ghost" className={COURSE_TOOLBAR_ICON} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  );
}
