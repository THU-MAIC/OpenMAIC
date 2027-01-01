'use client';

/**
 * The course controls of a classroom header, with one look and one rhythm
 * wherever a course is open: the workspace pane (split and full screen), the
 * standalone classroom page and its editor's command bar.
 *
 * Groups sit 16px apart (`CourseToolbar`). Inside a group (`CourseToolbarGroup`)
 * icon buttons sit 4px apart, and a labelled button keeps 8px to the icon after
 * it (`COURSE_TOOLBAR_LABELLED`). Every icon button is `COURSE_TOOLBAR_ICON`: a
 * 32px target with a 16px slate icon.
 *
 * The host's `courseActions` slot is drawn here too, so its button and menu
 * entries match the header's own.
 *
 * Tailwind rather than the workspace stylesheet: the standalone classroom page
 * renders this too, and that route does not load `workspace-shell.css`.
 */

import { useState, type ReactNode } from 'react';
import { SquareArrowOutUpRight } from 'lucide-react';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils/cn';
import {
  useWorkbenchShellExtensions,
  type WorkbenchShellCourse,
  type WorkbenchShellCourseAction,
  type WorkbenchShellCourseActions,
  type WorkbenchShellMenuItem,
} from '@/lib/workbench/shell-extensions';

/** An icon button of a classroom header. Put a `size-4` icon in it. */
export const COURSE_TOOLBAR_ICON =
  'inline-flex size-8 shrink-0 items-center justify-center rounded-[9px] text-slate-500 transition-colors hover:bg-[color-mix(in_srgb,var(--om-accent-solid)_8%,transparent)] hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/40 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-500 dark:text-slate-400 dark:hover:text-slate-50 dark:disabled:hover:text-slate-400';

/** A labelled button in a group: 8px to the icon button after it. */
export const COURSE_TOOLBAR_LABELLED = 'me-1';

/** The groups of a header's course controls, 16px apart. */
export function CourseToolbar({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      data-testid="course-toolbar"
      className={cn('flex min-w-0 shrink-0 items-center gap-4', className)}
    >
      {children}
    </div>
  );
}

/** Controls that belong together, such as undo and redo, 4px apart. */
export function CourseToolbarGroup({
  children,
  className,
  testId,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}) {
  return (
    <div data-testid={testId} className={cn('flex shrink-0 items-center gap-1', className)}>
      {children}
    </div>
  );
}

/** What the host's `courseActions` slot gives for this course, if anything. */
export function useCourseHostActions(
  course: WorkbenchShellCourse | null,
): WorkbenchShellCourseActions | null {
  const { courseActions } = useWorkbenchShellExtensions();
  if (!course || !courseActions) return null;
  return courseActions(course) ?? null;
}

/** The host's icon button: it runs its action, or opens its panel under it. */
export function CourseHostAction({
  action,
  className = COURSE_TOOLBAR_ICON,
  iconClassName = 'size-4',
}: {
  readonly action: WorkbenchShellCourseAction;
  readonly className?: string;
  readonly iconClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const Icon = action.icon;
  const tip = action.tooltip ?? action.label;
  const button = (
    <button
      type="button"
      data-testid={`course-host-action-${action.id}`}
      aria-label={action.label}
      disabled={action.disabled}
      onClick={action.panel ? undefined : action.onSelect}
      className={className}
    >
      <Icon className={iconClassName} aria-hidden />
    </button>
  );

  if (action.disabled) {
    return (
      <Tooltip>
        {/* A disabled button takes neither pointer nor focus: its frame does, and says why. */}
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className="inline-flex shrink-0 rounded-[9px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/40"
          >
            {button}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">{tip}</TooltipContent>
      </Tooltip>
    );
  }

  if (!action.panel) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent side="bottom">{tip}</TooltipContent>
      </Tooltip>
    );
  }

  const panel = action.panel;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>{button}</PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{tip}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        className="w-auto p-0"
        data-testid={`course-host-panel-${action.id}`}
      >
        {open ? panel(() => setOpen(false)) : null}
      </PopoverContent>
    </Popover>
  );
}

/** A host's entry in a course's More menu. */
export function CourseHostMenuItem({ item }: { readonly item: WorkbenchShellMenuItem }) {
  const Icon = item.icon;
  const body = (
    <>
      {Icon ? (
        <Icon className="size-4 shrink-0 text-gray-400" aria-hidden />
      ) : (
        <span className="size-4 shrink-0" />
      )}
      <span className="flex-1">{item.label}</span>
      {item.trailing ? (
        <span className="text-xs text-muted-foreground">{item.trailing}</span>
      ) : item.external ? (
        <SquareArrowOutUpRight className="size-3 opacity-50" aria-hidden="true" />
      ) : null}
    </>
  );
  return (
    <DropdownMenuItem
      asChild={!!item.href}
      data-testid={`course-host-menu-item-${item.id}`}
      onSelect={() => item.onSelect?.()}
      className="cursor-pointer gap-2.5"
    >
      {item.href ? (
        <a
          href={item.href}
          {...(item.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
        >
          {body}
        </a>
      ) : (
        body
      )}
    </DropdownMenuItem>
  );
}
