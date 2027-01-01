'use client';

/**
 * The course's issues list — the phase-2 surface of `collectCourseIssues`
 * (RFC #1899 / issue #2329). The list opens from the workspace pane and
 * standalone classroom headers and groups problems by page: the page name is
 * itself a "Go to" button and each issue is a non-interactive text row. The
 * one "Fix with AI" entry point is course-level, in the popover header.
 *
 * A header that edits the course wraps its controls in `CourseIssuesProvider`,
 * which reads the list once for all of them: the count pill beside undo/redo
 * (`CourseIssuesPill`, shown only while there are issues) and the entry in the
 * More menu, which opens the same list (`CourseIssuesPopover`).
 *
 * It shows what the saved document says, as the server derives it (the same
 * derivation as the agent's `list_course_issues`): an entry disappears once
 * its fix is saved, never by bookkeeping. Narration issues whose
 * device-local audio evidence has not been checked yet stay hidden, so the
 * list never guesses; nor is a list that could not be read passed off as "no
 * issues". An interactive page's runtime errors are not listed here: they are
 * reported to the agent by the tool that wrote the page.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { CheckCircle, TriangleAlert } from 'lucide-react';
import type { CourseIssue, CourseIssueKind } from '@openmaic/dsl';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useCourseIssues } from '@/lib/edit/use-course-issues';
import { useStageStore } from '@/lib/store/stage';
import { agentFixPageLabel, useAgentFix } from '@/lib/workbench/agent-fix-handoff';
import { cn } from '@/lib/utils';

const KIND_LABEL_KEY: Record<CourseIssueKind, string> = {
  'speech-without-audio': 'edit.issues.kind.speechWithoutAudio',
  'media-not-generated': 'edit.issues.kind.mediaNotGenerated',
  'dangling-cue': 'edit.issues.kind.danglingCue',
  'empty-actions': 'edit.issues.kind.emptyActions',
  'empty-speech': 'edit.issues.kind.emptySpeech',
  'unbound-cue': 'edit.issues.kind.unboundCue',
  'empty-discussion': 'edit.issues.kind.emptyDiscussion',
};

/** The issues a header shows, once read for all of its controls. */
export interface OfferedCourseIssues {
  readonly issues: readonly CourseIssue[];
  readonly count: number;
  readonly hasError: boolean;
  /** The list could not be read, and none are known for this course. */
  readonly unavailable: boolean;
}

const CourseIssuesContext = createContext<OfferedCourseIssues | null>(null);

/**
 * Offers the course's issues to the controls inside: read only while
 * `enabled`, so a header can keep it mounted across Learn and Edit.
 */
export function CourseIssuesProvider({
  enabled = true,
  children,
}: {
  readonly enabled?: boolean;
  readonly children?: ReactNode;
}) {
  const { issues: collected, unavailable } = useCourseIssues(enabled);
  const value = useMemo<OfferedCourseIssues | null>(() => {
    if (!enabled) return null;
    const issues = collected.filter((issue) => issue.evidence !== 'local-audio-unchecked');
    return {
      issues,
      count: issues.length,
      hasError: issues.some((issue) => issue.severity === 'error'),
      unavailable,
    };
  }, [enabled, collected, unavailable]);
  return <CourseIssuesContext.Provider value={value}>{children}</CourseIssuesContext.Provider>;
}

/** The course's issues where a header offers them; null elsewhere. */
export function useOfferedCourseIssues(): OfferedCourseIssues | null {
  return useContext(CourseIssuesContext);
}

/**
 * The count beside undo/redo: amber for warnings, red once one is an error.
 * Nothing while the course has no issues; the More menu still opens the list.
 */
export function CourseIssuesPill() {
  const { t } = useI18n();
  const offered = useOfferedCourseIssues();
  const [open, setOpen] = useState(false);
  if (!offered || offered.count === 0) return null;
  const { count, hasError } = offered;
  const label = t('edit.issues.buttonLabelWithCount', { count });
  return (
    <CourseIssuesPopover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="edit-course-issues"
          aria-label={label}
          title={label}
          className={cn(
            'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2 text-xs font-semibold tabular-nums transition-colors',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/40',
            hasError
              ? 'border-red-200 bg-red-50 text-red-600 hover:bg-red-100 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-300'
              : 'border-amber-200 bg-amber-50 text-amber-600 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300',
          )}
        >
          <TriangleAlert className="size-3.5" aria-hidden />
          <span
            data-testid="edit-course-issues-count"
            data-severity={hasError ? 'error' : 'warning'}
          >
            {count > 9 ? '9+' : count}
          </span>
        </button>
      </PopoverTrigger>
    </CourseIssuesPopover>
  );
}

/**
 * The list, opening down from `children`: the pill's trigger, or an anchor
 * such as the More menu's button.
 */
export function CourseIssuesPopover({
  open,
  onOpenChange,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children?: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {children}
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        className="w-96 p-0"
        data-testid="course-issues-popover"
      >
        <CourseIssuesList onClose={() => onOpenChange(false)} />
      </PopoverContent>
    </Popover>
  );
}

function CourseIssuesList({ onClose }: { readonly onClose: () => void }) {
  const { t } = useI18n();
  const offered = useOfferedCourseIssues();
  const scenes = useStageStore((s) => s.scenes);
  const courseId = useStageStore((s) => s.stage?.id);
  const setCurrentSceneId = useStageStore((s) => s.setCurrentSceneId);
  const { handOff } = useAgentFix();
  const issues = offered?.issues;
  const unavailable = offered?.unavailable ?? false;
  const groups = useMemo(() => {
    const byScene = new Map<string, { sceneId: string; page: string; issues: CourseIssue[] }>();
    for (const [index, scene] of scenes.entries()) {
      byScene.set(scene.id, {
        sceneId: scene.id,
        page: agentFixPageLabel(t, index, scene.title),
        issues: [],
      });
    }
    for (const issue of issues ?? []) byScene.get(issue.sceneId)?.issues.push(issue);
    return [...byScene.values()].filter((group) => group.issues.length > 0);
  }, [scenes, issues, t]);
  const fixCourse = () => {
    if (!handOff || !courseId) return;
    handOff({ courseId, prefill: t('edit.issues.fixPrefill') });
    onClose();
  };
  const fixEnabled = handOff !== null && !!courseId;
  const goTo = (sceneId: string) => {
    setCurrentSceneId(sceneId);
    onClose();
  };
  const count = issues?.length ?? 0;

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 py-2 dark:border-gray-800">
        <span className="text-xs font-medium text-gray-600 dark:text-gray-300">
          {count > 0 ? t('edit.issues.summary', { count }) : t('edit.issues.buttonLabel')}
        </span>
        {count > 0 && fixEnabled ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="course-issues-fix-all"
            onClick={fixCourse}
          >
            {t('edit.issues.fixWithAgent')}
          </Button>
        ) : null}
      </div>
      <div className="max-h-80 overflow-y-auto p-1.5">
        {groups.length === 0 ? (
          // A list that could not be read is not a course without issues.
          <div
            className="flex flex-col items-center gap-1 px-2 py-4 text-xs text-gray-400 dark:text-gray-500"
            data-testid={unavailable ? 'course-issues-unavailable' : undefined}
          >
            {unavailable ? (
              <TriangleAlert className="size-4" aria-hidden />
            ) : (
              <CheckCircle className="size-4" aria-hidden />
            )}
            <p>{t(unavailable ? 'edit.issues.loadFailed' : 'edit.issues.empty')}</p>
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.sceneId} className="mb-1 last:mb-0">
              {/* Page row: clicking goes to the page. */}
              <div className="flex items-center justify-between gap-1 rounded-md px-1 py-0.5 hover:bg-gray-100/70 dark:hover:bg-gray-800/60">
                <button
                  type="button"
                  data-testid={`course-issue-goto-${group.sceneId}`}
                  onClick={() => goTo(group.sceneId)}
                  className="min-w-0 flex-1 truncate text-left text-[11px] font-medium text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
                  aria-label={t('edit.issues.goToPage', { page: group.page })}
                >
                  {group.page}
                </button>
              </div>
              {/* Issue rows: non-interactive text lines with severity dot. */}
              {group.issues.map((issue) => (
                <div
                  key={issue.id}
                  data-testid="course-issue-item"
                  data-kind={issue.kind}
                  data-severity={issue.severity}
                  className="flex items-start gap-2 px-2 py-1"
                >
                  <span
                    aria-hidden
                    className={cn(
                      'mt-1.5 size-1.5 shrink-0 rounded-full',
                      issue.severity === 'error' ? 'bg-red-500' : 'bg-amber-400 dark:bg-amber-500',
                    )}
                  />
                  <p className="text-xs text-gray-600 dark:text-gray-300">
                    {t(KIND_LABEL_KEY[issue.kind])}
                  </p>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </>
  );
}
