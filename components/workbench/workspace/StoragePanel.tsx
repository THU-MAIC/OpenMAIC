'use client';

/**
 * The storage panel: what holds the owner's share of the asset pool, and the
 * one cleanup it offers. It opens from the file-storage cell of the knowledge
 * base page (#2634), which #2632 hid until a panel like this existed.
 *
 * Three groups, largest first. Courses are the only group with a Delete
 * button, because a course is deleted in one step and frees its bytes at once,
 * and the delete is the workspace's own (`onDeleteCourse`), so My courses and
 * the open tabs follow. Materials link back to the list right below the cell,
 * where they are deleted one by one. The last group is what no course or
 * material holds yet, and it has no button: those bytes are on their way into
 * a course, and what never arrives is released by the server.
 *
 * The breakdown is read each time the panel opens and after each delete. It
 * never comes from the listing, whose `limits` carry the total alone.
 */
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { Clock, FileText, FolderOpen, LoaderCircle } from 'lucide-react';
import { useEffect, useState, type ReactElement, type ReactNode } from 'react';

import { useFloatingLayerOwnerProps } from '@/components/ui/floating-layer-owner';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils/cn';
import {
  fetchLibraryStorage,
  formatMaterialBytes,
  type LibraryLimits,
  type LibraryStorage,
} from '@/lib/workbench/material-library-client';

/** Course rows listed before the panel says how many more there are. */
const SHOWN_COURSES = 3;

const ROW = 'flex items-center gap-2.5 rounded-lg px-3 py-1.5';
const ROW_ICON = 'size-4 shrink-0 text-[color:var(--ws-ink-mute)]';
const ROW_NAME = 'min-w-0 flex-1 truncate text-[13px] text-[color:var(--ws-ink)]';
const ROW_SIZE = 'text-[13px] font-medium tabular-nums text-[color:var(--ws-ink)]';
const ROW_ACTION =
  'shrink-0 rounded-md px-2 py-1 text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ws-accent)]';
const LABEL =
  'border-t border-[color:var(--ws-line-soft)] px-3 pb-1 pt-3 first:border-t-0 text-[11px] font-medium tracking-wide text-[color:var(--ws-ink-mute)]';
const HINT = 'px-3 pb-1 pl-[38px] text-[12px] leading-5 text-[color:var(--ws-ink-mute)]';

/**
 * The panel's popover. Portalled into the workspace root, like the workspace's
 * dropdowns are, so the shell's `--ws-*` tokens reach it; `@/components/ui/popover`
 * portals to the document body, where they do not exist.
 */
export function StoragePopover({
  open,
  onOpenChange,
  trigger,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger: ReactElement;
  readonly children: ReactNode;
}) {
  const ownerProps = useFloatingLayerOwnerProps();
  const workspaceRoot =
    typeof document === 'undefined'
      ? undefined
      : (document.querySelector<HTMLElement>('.ws-root') ?? undefined);
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <PopoverPrimitive.Trigger asChild>{trigger}</PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={workspaceRoot}>
        <PopoverPrimitive.Content
          data-slot="popover-content"
          align="end"
          sideOffset={8}
          collisionPadding={16}
          className="kb-storage-popover pro-popover z-[60] max-h-(--radix-popover-content-available-height) w-[560px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-[color:var(--ws-line)] bg-[color:var(--ws-raised)] text-[color:var(--ws-ink)] shadow-[var(--ws-lift)] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0"
          {...ownerProps}
        >
          {children}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export function StoragePanel({
  limits,
  onDeleteCourse,
  onChanged,
  onManageMaterials,
}: {
  /** The listing's limits. Their material count is the number of files beside the materials' bytes. */
  readonly limits: LibraryLimits;
  /** The workspace's course delete: it removes the course from My courses and closes its tab. */
  readonly onDeleteCourse: (courseId: string) => Promise<boolean>;
  /** A course was deleted, so the caller's limits are stale. */
  readonly onChanged: () => void;
  /** Leave the panel for the knowledge base list, where materials are managed. */
  readonly onManageMaterials: () => void;
}) {
  const { t, locale } = useI18n();
  const [storage, setStorage] = useState<LibraryStorage | null>(null);
  const [failed, setFailed] = useState(false);
  /** Bumped to read the breakdown again (the panel's Retry). */
  const [attempt, setAttempt] = useState(0);
  /** The course whose Delete was pressed once and asks for a second press. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // What was read stays on screen while it is read again, so a delete does
    // not empty the panel for a moment.
    setFailed(false);
    fetchLibraryStorage(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setStorage(value);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        console.warn('Could not read the storage usage:', error);
        setFailed(true);
      },
    );
    return () => controller.abort();
  }, [attempt]);

  const bytes = (value: number) => formatMaterialBytes(value, locale);

  /** One Delete press. The first asks, the second deletes, as the ⋯ menus do. */
  const clickDelete = async (courseId: string) => {
    if (confirming !== courseId) {
      setConfirming(courseId);
      return;
    }
    setConfirming(null);
    setDeleting(courseId);
    try {
      await onDeleteCourse(courseId);
    } finally {
      setDeleting(null);
      // Whether or not the delete went through, the panel shows what is held now.
      onChanged();
      setAttempt((current) => current + 1);
    }
  };

  const summary = (() => {
    if (!storage) return null;
    const used = bytes(storage.usedBytes);
    if (storage.quotaBytes === null)
      return t('workspace.knowledgeBase.storage.summaryUnlimited', { used });
    return t('workspace.knowledgeBase.storage.summary', {
      used,
      max: bytes(storage.quotaBytes),
      left: bytes(Math.max(0, storage.quotaBytes - storage.usedBytes)),
    });
  })();

  const courses = storage?.courses ?? [];
  const shown = courses.slice(0, SHOWN_COURSES);
  const hidden = courses.slice(SHOWN_COURSES);

  return (
    <div data-testid="kb-storage-panel">
      <div className="flex items-baseline justify-between gap-4 px-4 pb-2 pt-3.5">
        <span className="text-[14px] font-semibold">
          {t('workspace.knowledgeBase.storage.title')}
        </span>
        {summary ? (
          <span
            data-testid="kb-storage-summary"
            className="text-[12px] text-[color:var(--ws-ink-mute)]"
          >
            {summary}
          </span>
        ) : null}
      </div>

      {failed ? (
        <div
          role="alert"
          className="flex items-center gap-2 px-4 py-6 text-[13px] text-[color:var(--ws-ink-soft)]"
        >
          <span>{t('workspace.knowledgeBase.storage.loadFailed')}</span>
          <button
            type="button"
            data-testid="kb-storage-retry"
            onClick={() => setAttempt((current) => current + 1)}
            className="text-[color:var(--ws-accent)] underline underline-offset-2"
          >
            {t('workspace.knowledgeBase.retry')}
          </button>
        </div>
      ) : null}

      {!storage && !failed ? (
        <div className="flex items-center gap-2 px-4 py-6 text-[13px] text-[color:var(--ws-ink-mute)]">
          <LoaderCircle className="size-4 animate-spin" strokeWidth={1.75} aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      ) : null}

      {storage ? (
        <>
          <div>
            <div className={LABEL}>{t('workspace.knowledgeBase.storage.coursesLabel')}</div>
            {shown.map((course) => {
              const asked = confirming === course.courseId;
              const busy = deleting === course.courseId;
              return (
                <div
                  key={course.courseId}
                  data-testid={`kb-storage-course-${course.courseId}`}
                  className={cn(ROW, 'hover:bg-[color:var(--ws-tint)]')}
                >
                  <FileText className={ROW_ICON} strokeWidth={1.75} aria-hidden="true" />
                  <span className={ROW_NAME}>
                    {course.name}
                    <span className="ml-1.5 text-[12px] text-[color:var(--ws-ink-mute)]">
                      {t('workspace.knowledgeBase.storage.courseMedia', {
                        count: course.mediaCount,
                      })}
                    </span>
                  </span>
                  <span className={ROW_SIZE}>{bytes(course.bytes)}</span>
                  {busy ? (
                    <LoaderCircle
                      className="size-3.5 shrink-0 animate-spin text-[color:var(--ws-ink-mute)]"
                      strokeWidth={1.75}
                      role="status"
                      aria-label={t('common.loading')}
                    />
                  ) : (
                    <button
                      type="button"
                      data-testid={`kb-storage-course-${course.courseId}-${asked ? 'confirm-delete' : 'delete'}`}
                      aria-label={
                        asked
                          ? t('workspace.confirmDelete')
                          : t('workspace.knowledgeBase.storage.deleteCourse', { name: course.name })
                      }
                      onClick={() => void clickDelete(course.courseId)}
                      className={cn(
                        ROW_ACTION,
                        'text-[color:var(--ws-fail-ink)] hover:bg-[color:var(--ws-tint-strong)]',
                      )}
                    >
                      {asked ? t('workspace.confirmDelete') : t('workspace.delete')}
                    </button>
                  )}
                </div>
              );
            })}
            {hidden.length > 0 ? (
              <div data-testid="kb-storage-more-courses" className={cn(HINT, 'py-1.5')}>
                {t('workspace.knowledgeBase.storage.moreCourses', {
                  count: hidden.length,
                  bytes: bytes(hidden.reduce((sum, course) => sum + course.bytes, 0)),
                })}
              </div>
            ) : null}
            {courses.length === 0 ? (
              <div className={cn(HINT, 'py-1.5 text-[13px]')}>
                {t('workspace.knowledgeBase.storage.noCourses')}
              </div>
            ) : null}
          </div>

          <div>
            <div className={LABEL}>{t('workspace.knowledgeBase.storage.materialsLabel')}</div>
            <div data-testid="kb-storage-materials" className={ROW}>
              <FolderOpen className={ROW_ICON} strokeWidth={1.75} aria-hidden="true" />
              <span className={ROW_NAME}>
                {t('workspace.knowledgeBase.storage.materialsRow', { count: limits.usedCount })}
              </span>
              <span className={ROW_SIZE}>{bytes(storage.materials.bytes)}</span>
              <button
                type="button"
                data-testid="kb-storage-manage-materials"
                onClick={onManageMaterials}
                className={cn(
                  ROW_ACTION,
                  'text-[color:var(--ws-accent)] hover:bg-[color:var(--ws-accent-wash)]',
                )}
              >
                {t('workspace.knowledgeBase.storage.manageMaterials')}
              </button>
            </div>
          </div>

          {storage.otherBytes > 0 ? (
            <div>
              <div className={LABEL}>{t('workspace.knowledgeBase.storage.otherLabel')}</div>
              <div data-testid="kb-storage-other" className={ROW}>
                <Clock className={ROW_ICON} strokeWidth={1.75} aria-hidden="true" />
                <span className={ROW_NAME}>{t('workspace.knowledgeBase.storage.unassigned')}</span>
                <span className={ROW_SIZE}>{bytes(storage.otherBytes)}</span>
              </div>
              <p className={HINT}>{t('workspace.knowledgeBase.storage.unassignedHint')}</p>
            </div>
          ) : null}
        </>
      ) : null}

      <p className="border-t border-[color:var(--ws-line-soft)] px-4 pb-3 pt-2.5 text-[12px] leading-5 text-[color:var(--ws-ink-mute)]">
        {t('workspace.knowledgeBase.storage.foot')}
      </p>
    </div>
  );
}
