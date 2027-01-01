'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  Archive,
  Captions,
  ChevronDown,
  CircleHelp,
  Copy,
  Download,
  FileCode,
  FileDown,
  Film,
  ListChecks,
  Loader2,
  Minimize2,
  Monitor,
  Moon,
  MoreHorizontal,
  NotebookText,
  Package,
  Settings,
  Sparkles,
  Sun,
} from 'lucide-react';
import Link from 'next/link';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useTheme } from '@/lib/hooks/use-theme';
import { useStageStore } from '@/lib/store';
import { useMediaGenerationStore } from '@/lib/store/media-generation';
import { exportCourse, refreshVideos, resumeExports } from '@/lib/export/export-course';
import { hasPlaybackMedia, isExportReady } from '@/lib/export/export-ready';
import { isVideoExportEnabled } from '@/lib/config/feature-flags';
import { showViewerCopyHint } from '@/lib/export/copy-hint';
import { isWorkbenchEnabled } from '@/lib/config/feature-flags';
import { useCourseExports } from '@/lib/store/course-exports';
import { isVideoExportReady } from '@/lib/video-export-app/export-ready';
import { CircularProgress } from '@/components/ui/circular-progress';
import { VideoExportDialog } from './video-export-dialog';
import { LanguageSwitcher } from '../language-switcher';
import { SettingsDialog } from '../settings';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PopoverAnchor } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { StageMode } from '@/lib/types/stage';
import type { StartExportBody } from '@/runtime/contract/generated/sdk';
import { ClassroomModeSwitch } from '@/components/workbench/ClassroomModeSwitch';
import {
  COURSE_TOOLBAR_ICON,
  COURSE_TOOLBAR_LABELLED,
  CourseHostAction,
  CourseHostMenuItem,
  CourseToolbarGroup,
  useCourseHostActions,
} from '@/components/workbench/CourseToolbar';
import { CourseIssuesPopover, useOfferedCourseIssues } from '@/components/edit/CourseIssues';
import { useIsHidden } from '@/lib/workbench/shell-extensions';
import { isCourseWriteLocked } from '@/lib/workbench/course-read-only';
import { useAgentBuildingCourse } from '@/lib/workbench/use-agent-building-course';

function useSafeRouter() {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

/** File formats by their own names, the same in every language. */
const SUBTITLES = [
  ['subtitles-srt', 'SubRip (.srt)'],
  ['subtitles-vtt', 'WebVTT (.vtt)'],
] as const;

interface ExportMenuItemProps {
  readonly icon: ReactNode;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly className?: string;
}

function ExportMenuItem({
  icon,
  label,
  description,
  onSelect,
  disabled,
  title,
  className,
}: ExportMenuItemProps) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={onSelect}
      className={cn('cursor-pointer gap-2.5', className)}
      title={title}
    >
      {icon}
      {description ? (
        <div>
          <div>{label}</div>
          <div className="text-[11px] text-gray-400 dark:text-gray-500">{description}</div>
        </div>
      ) : (
        <span>{label}</span>
      )}
    </DropdownMenuItem>
  );
}

interface HeaderControlsProps {
  readonly mode?: StageMode;
  readonly canEdit?: boolean;
  readonly onToggleEditMode?: () => void;
  /**
   * The workbench is part of this build. The edit control becomes the
   * workspace's Learn | Edit switch (still flipping THIS page's editor), and
   * `onOpenInWorkspace`, when the workspace is reachable, adds the collapse
   * glyph that opens this course in it — the standalone page is the
   * workspace's full-screen classroom, entered from outside.
   */
  readonly workbenchControls?: boolean;
  readonly onOpenInWorkspace?: () => void;
  /**
   * Someone viewing a course they do not own: where to make a course of their
   * own (the workbench). Shown before the export control, in the accent; an
   * icon alone on a narrow screen, so the course title keeps its room.
   */
  readonly makeOwnCourseHref?: string;
  /**
   * Whether the viewer can copy this course via `POST /api/stages/[id]/copy`.
   * Separate from `makeOwnCourseHref` because PBL courses still offer
   * "Make your own course" and local-only deployments without server
   * persistence cannot serve the copy route.
   */
  readonly canCopyCourse?: boolean;
  readonly showGlobalControls?: boolean;
  readonly showCourseActions?: boolean;
  /**
   * A labelled action first in the course actions, before the host's button
   * and the More menu, such as the workspace's "Edit with AI".
   */
  readonly leading?: ReactNode;
  /** Replays the editing guide; offered in the More menu while it is given. */
  readonly onEditGuide?: () => void;
  /**
   * `default` — the chunky h-9 pill used in the playback Stage Header.
   * `compact` — slightly tighter padding for embedding in CommandBar's
   * right slot (Pro mode chrome already eats height, so the pill backs
   * off ring weight / blur to keep the CommandBar quiet).
   */
  readonly variant?: 'default' | 'compact';
}

/**
 * Stage-level controls: language picker, theme picker, settings modal trigger
 * (the global pill), the course actions (the host's button and the More menu:
 * export, course issues, the editing guide and the host's entries) and the
 * edit control. Extracted out of `Header` so the Pro mode CommandBar can
 * absorb the same affordances and the playback Header doesn't need to stay
 * mounted just to host them — Pro mode therefore lands on a single top-chrome
 * bar instead of stacking the Stage Header above the EditShell CommandBar.
 *
 * The controls come as sibling groups, without a wrapper of their own: the
 * header that renders them spaces its groups (see `CourseToolbar`), so the
 * rhythm is set in one place.
 *
 * Only one instance is ever mounted at a time (Stage renders Header
 * for playback and EditShell.CommandBar's trailing slot for edit, but
 * never both), so dropdown / dialog state and refs stay co-located
 * here without cross-instance leakage.
 */
export function HeaderControls({
  mode,
  canEdit,
  onToggleEditMode,
  workbenchControls = false,
  onOpenInWorkspace,
  makeOwnCourseHref,
  canCopyCourse = false,
  showGlobalControls = true,
  showCourseActions = true,
  leading,
  onEditGuide,
  variant = 'default',
}: HeaderControlsProps) {
  const { t, locale } = useI18n();
  const { theme, setTheme } = useTheme();
  const router = useSafeRouter();
  const settingsHidden = useIsHidden('settings');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [videoDialogOpen, setVideoDialogOpen] = useState(false);
  const [copying, setCopying] = useState(false);

  const stage = useStageStore((s) => s.stage);
  const host = useCourseHostActions(
    showCourseActions && stage?.id ? { id: stage.id, name: stage.name } : null,
  );
  const hostMenuItems = host?.menuItems ?? [];
  const courseIssues = useOfferedCourseIssues();
  const [issuesOpen, setIssuesOpen] = useState(false);
  // Open the issues popover once the More menu has finished closing; opening it
  // synchronously inside onSelect races with the menu's close transition and
  // focus restoration, which immediately dismisses the popover.
  const issuesRequested = useRef(false);
  const showCopyAction = Boolean(
    canCopyCourse && stage?.id && showCourseActions && mode !== 'edit',
  );

  const handleCopyCourse = async () => {
    if (copying || !stage?.id) return;
    setCopying(true);
    try {
      const res = await fetch(`/api/stages/${encodeURIComponent(stage.id)}/copy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });
      if (!res.ok) {
        let data:
          | {
              error?: string | { code?: string; message?: string };
              errorCode?: string;
              details?: string;
            }
          | undefined;
        try {
          data = await res.json();
        } catch {
          // ignore
        }
        const nested =
          typeof data?.error === 'object' && data.error !== null ? data.error : undefined;
        const errorCode = data?.errorCode ?? nested?.code;
        const serverMessage =
          typeof data?.error === 'string' ? data.error : (nested?.message ?? data?.details);
        const message =
          errorCode === 'ASSET_QUOTA_EXCEEDED'
            ? t('classroom.copyQuotaRefused')
            : errorCode === 'PBL_COPY_UNSUPPORTED'
              ? t('classroom.copyPblV3Unsupported')
              : errorCode === 'RATE_LIMITED'
                ? t('classroom.copyRateLimited')
                : errorCode === 'COURSE_GENERATING'
                  ? t('classroom.copyGenerating')
                  : serverMessage || t('classroom.copyFailed');
        toast.error(message);
        return;
      }
      const data = (await res.json()) as { id: string };
      toast.success(t('classroom.copySuccess'));
      if (router) {
        router.push(`/classroom/${data.id}`);
      } else if (typeof window !== 'undefined') {
        window.location.assign(`/classroom/${data.id}`);
      }
    } catch {
      toast.error(t('classroom.copyFailed'));
    } finally {
      setCopying(false);
    }
  };

  // Export plumbing — uses the stage / media task stores to check
  // readiness, then hands off to the export hooks. Available in both
  // playback and edit chrome, in the More menu, so its place is stable
  // across mode swaps.
  const scenes = useStageStore((s) => s.scenes);
  const generatingOutlines = useStageStore((s) => s.generatingOutlines);
  const failedOutlines = useStageStore((s) => s.failedOutlines);
  const isOwner = useStageStore((s) => s.isOwner);
  const mediaTasks = useMediaGenerationStore((s) => s.tasks);
  const {
    busy: exporting,
    videoByCourse,
    videoAvailable,
    videos,
    videoOptions,
  } = useCourseExports();
  const video = stage ? videoByCourse.get(stage.id) : undefined;
  const videoExportEnabled = isVideoExportEnabled();
  const latestT = useRef(t);
  useEffect(() => {
    latestT.current = t;
  }, [t]);
  useEffect(
    () =>
      resumeExports((key, options) => latestT.current(key, options), {
        videos: videoExportEnabled,
      }),
    [videoExportEnabled],
  );
  const exportAs = (what: StartExportBody) => {
    if (!stage?.id) return;
    const classroomUrl = `${window.location.origin}/classroom/${encodeURIComponent(stage.id)}`;
    void exportCourse(stage.id, { ...what, language: locale, classroomUrl }, t);
  };
  // The render service may go away with a video still to be fetched.
  const videoOffered =
    videoExportEnabled &&
    (videoAvailable ||
      video !== undefined ||
      videos.some(({ courseId }) => courseId === stage?.id));
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const openMoreMenu = (open: boolean) => {
    if (open) issuesRequested.current = false;
    setMoreMenuOpen(open);
    // The render service may have come or gone, and a finished video expired.
    if (open && videoExportEnabled) refreshVideos().catch(() => undefined);
  };

  // Keep the original full-generation gate for the export menu. Script files
  // are text-only, but the latest review confirmed that this menu intentionally
  // stays unavailable until all media tasks have completed or failed.
  const canExport = isExportReady({ scenes, generatingOutlines, failedOutlines }, mediaTasks);
  // The video export is the exception for videos: it skips the ones still
  // generating and says so, so they do not hold it back.
  const canExportVideo =
    videoOffered && isVideoExportReady({ scenes, generatingOutlines, failedOutlines }, mediaTasks);
  const canOpenExportMenu = canExport || canExportVideo;
  // Why Export is unavailable, said under it.
  const exportUnavailable = exporting
    ? t('export.exporting')
    : canOpenExportMenu
      ? undefined
      : t('share.notReady');
  // Only read while the menu is open: the scan walks every scene's actions.
  const htmlHasPlaybackMedia = moreMenuOpen && hasPlaybackMedia(scenes);

  const compact = variant === 'compact';
  const editChecked = mode === 'edit';
  const editDisabled = !canEdit && mode !== 'edit';
  // The workspace's own sentence while the course is being written.
  const courseGenerating = useStageStore((s) => s.courseGenerating);
  const agentBuilding = useAgentBuildingCourse(stage?.id);
  const editDisabledHint = t(
    isCourseWriteLocked({ courseGenerating, agentBuilding })
      ? 'workspace.editingUnavailableGenerating'
      : 'stage.editDisabledHint',
  );
  // The edit control without the workbench.
  const editSwitch = onToggleEditMode && !workbenchControls && (
    <label
      className={cn(
        'shrink-0 inline-flex items-center gap-2.5 rounded-full border shadow-sm transition-colors duration-200',
        'bg-white/60 dark:bg-gray-800/60 backdrop-blur-md',
        compact ? 'h-8 px-2.5' : 'h-9 px-3',
        editChecked
          ? 'border-violet-500/60 dark:border-violet-400/60'
          : 'border-gray-100/50 dark:border-gray-700/50',
        editDisabled
          ? 'opacity-60 cursor-not-allowed'
          : 'cursor-pointer hover:border-violet-400/60 dark:hover:border-violet-500/50',
      )}
      title={
        editDisabled ? undefined : editChecked ? t('stage.doneEditing') : t('stage.editCourse')
      }
    >
      <span
        className={cn(
          'text-[11px] font-bold uppercase tracking-[0.14em] tabular-nums select-none transition-colors duration-200',
          editChecked ? 'text-violet-600 dark:text-violet-300' : 'text-gray-500 dark:text-gray-400',
        )}
      >
        {t('stage.editToggle')}
      </span>
      <Switch
        checked={editChecked}
        onCheckedChange={onToggleEditMode}
        disabled={editDisabled}
        aria-label={editChecked ? t('stage.doneEditing') : t('stage.editCourse')}
        className="data-[state=checked]:bg-violet-600 dark:data-[state=checked]:bg-violet-500"
      />
    </label>
  );
  // The workbench's form of the edit control: Learn | Edit, then the way into
  // the workspace. Both act on this page; the switch flips its own editor.
  const workbenchCluster =
    workbenchControls && (onToggleEditMode || onOpenInWorkspace) ? (
      <div className="flex shrink-0 items-center gap-2" data-testid="classroom-workbench-controls">
        {onToggleEditMode ? (
          <ClassroomModeSwitch
            learning={!editChecked}
            editingAllowed={!editDisabled}
            editingHint={editDisabled ? editDisabledHint : undefined}
            onLearn={() => {
              if (editChecked) onToggleEditMode();
            }}
            onEdit={() => {
              if (!editChecked && !editDisabled) onToggleEditMode();
            }}
          />
        ) : null}
        {onOpenInWorkspace ? (
          <button
            type="button"
            data-testid="classroom-open-in-workspace"
            onClick={onOpenInWorkspace}
            aria-label={t('stage.openInWorkspace')}
            title={t('stage.openInWorkspaceHint')}
            className={cn(
              'inline-flex shrink-0 items-center justify-center rounded-lg border shadow-sm transition-colors',
              'bg-white/80 dark:bg-gray-800/70 border-gray-200/70 dark:border-gray-700/60',
              'text-violet-600 dark:text-violet-300 hover:border-violet-300 dark:hover:border-violet-500/50',
              compact ? 'size-8' : 'size-9',
            )}
          >
            <Minimize2 className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    ) : null;

  // The More menu: Export (its formats a level down), then course issues and
  // the editing guide where they are offered, then the host's entries. Not a
  // settings function, so not inside the settings pill.
  const moreTrigger = (
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        data-testid="classroom-more"
        title={exporting ? t('export.exporting') : t('stage.moreActions')}
        aria-label={t('stage.moreActions')}
        className={COURSE_TOOLBAR_ICON}
      >
        {exporting ? (
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        ) : video ? (
          // Persistent ring: a video is made in the background; keep it
          // visible on the button whether or not the menu is open.
          <CircularProgress
            value={Math.round((video.job?.progress ?? 0) * 100)}
            size={20}
            className="text-primary"
          />
        ) : (
          <MoreHorizontal className="size-4" aria-hidden="true" />
        )}
      </button>
    </DropdownMenuTrigger>
  );
  const moreMenu = showCourseActions ? (
    <DropdownMenu modal={false} open={moreMenuOpen} onOpenChange={openMoreMenu}>
      {courseIssues ? (
        // The list opens down from this button, whether or not the count
        // beside undo/redo is showing.
        <CourseIssuesPopover open={issuesOpen} onOpenChange={setIssuesOpen}>
          <PopoverAnchor asChild>{moreTrigger}</PopoverAnchor>
        </CourseIssuesPopover>
      ) : (
        moreTrigger
      )}
      <DropdownMenuContent
        align="end"
        sideOffset={8}
        className="min-w-[220px]"
        onCloseAutoFocus={(event) => {
          if (!issuesRequested.current) return;
          issuesRequested.current = false;
          event.preventDefault();
          setIssuesOpen(true);
        }}
      >
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            data-testid="classroom-export"
            disabled={!canOpenExportMenu || exporting}
            className="cursor-pointer gap-2.5"
          >
            <Download className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
            {exportUnavailable ? (
              <div>
                <div>{t('export.menu')}</div>
                <div className="text-[11px] text-gray-400 dark:text-gray-500">
                  {exportUnavailable}
                </div>
              </div>
            ) : (
              <span>{t('export.menu')}</span>
            )}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[240px]">
            {/* PPTX and Resource Pack: choose per export whether quiz,
              interactive and PBL scenes get placeholder slides. */}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                disabled={!canExport}
                title={canExport ? undefined : t('export.mediaPending')}
                className="cursor-pointer gap-2.5"
              >
                <FileDown className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                <span>{t('export.pptx')}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[240px]">
                <ExportMenuItem
                  disabled={!canExport}
                  onSelect={() => exportAs({ format: 'pptx', placeholders: true })}
                  icon={<FileDown className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />}
                  label={t('export.withPlaceholders')}
                  description={t('export.withPlaceholdersDesc')}
                />
                <ExportMenuItem
                  disabled={!canExport}
                  onSelect={() => exportAs({ format: 'pptx', placeholders: false })}
                  icon={<FileDown className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />}
                  label={t('export.slidesOnly')}
                  description={t('export.slidesOnlyDesc')}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                disabled={!canExport}
                title={canExport ? undefined : t('export.mediaPending')}
                className="cursor-pointer gap-2.5"
              >
                <Package className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                <div>
                  <div>{t('export.resourcePack')}</div>
                  <div className="text-[11px] text-gray-400 dark:text-gray-500">
                    {t('export.resourcePackDesc')}
                  </div>
                </div>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[240px]">
                <ExportMenuItem
                  disabled={!canExport}
                  onSelect={() => exportAs({ format: 'resource-pack', placeholders: true })}
                  icon={<Package className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />}
                  label={t('export.packWithPlaceholders')}
                  description={t('export.withPlaceholdersDesc')}
                />
                <ExportMenuItem
                  disabled={!canExport}
                  onSelect={() => exportAs({ format: 'resource-pack', placeholders: false })}
                  icon={<Package className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />}
                  label={t('export.packSlidesOnly')}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <ExportMenuItem
              disabled={!canExport}
              onSelect={() => exportAs({ format: 'course-package' })}
              title={canExport ? undefined : t('export.mediaPending')}
              icon={<Archive className="w-4 h-4 text-gray-400 shrink-0" />}
              label={t('export.classroomZip')}
              description={t('export.classroomZipDesc')}
            />
            {/* Standalone HTML: choose per export whether narration audio and
              video clips are embedded. The option that fits the classroom
              comes first: with narration and video when the classroom has narration
              audio or slide video. */}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                disabled={!canExport}
                title={canExport ? undefined : t('export.mediaPending')}
                className="cursor-pointer gap-2.5"
              >
                <FileCode className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                <div>
                  <div>{t('export.html')}</div>
                  <div className="text-[11px] text-gray-400 dark:text-gray-500">
                    {t('export.htmlDesc')}
                  </div>
                </div>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[240px]">
                {(htmlHasPlaybackMedia
                  ? (['narration', 'silent'] as const)
                  : (['silent', 'narration'] as const)
                ).map((variant) => (
                  <ExportMenuItem
                    key={variant}
                    disabled={!canExport}
                    onSelect={() =>
                      exportAs({ format: 'html', narration: variant === 'narration' })
                    }
                    icon={
                      <FileCode className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                    }
                    label={t(
                      variant === 'narration' ? 'export.htmlWithNarration' : 'export.htmlSilent',
                    )}
                    description={t(
                      variant === 'narration'
                        ? 'export.htmlWithNarrationDesc'
                        : 'export.htmlSilentDesc',
                    )}
                  />
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                disabled={!canExport}
                title={canExport ? undefined : t('export.mediaPending')}
                className="cursor-pointer gap-2.5"
              >
                <NotebookText className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                <span>{t('export.script')}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[240px]">
                <ExportMenuItem
                  disabled={!canExport}
                  onSelect={() => exportAs({ format: 'script-md' })}
                  icon={
                    <NotebookText className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                  }
                  label={t('export.scriptMd')}
                  description={t('export.scriptMdDesc')}
                />
                <ExportMenuItem
                  disabled={!canExport}
                  onSelect={() => exportAs({ format: 'script-docx' })}
                  icon={
                    <NotebookText
                      className="w-4 h-4 text-gray-400 dark:text-gray-500"
                      aria-hidden="true"
                    />
                  }
                  label={t('export.scriptDocx')}
                  description={t('export.scriptDocxDesc')}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {videoExportEnabled && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger
                  disabled={!canExport}
                  title={canExport ? undefined : t('export.mediaPending')}
                  className="cursor-pointer gap-2.5"
                >
                  <Captions className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                  <span>{t('export.subtitles')}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[240px]">
                  {SUBTITLES.map(([format, name]) => (
                    <ExportMenuItem
                      key={format}
                      disabled={!canExport}
                      // Quiz pages scroll by resolution, so cues match the chosen video.
                      onSelect={() => exportAs({ format, resolution: videoOptions.resolution })}
                      icon={
                        <Captions className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
                      }
                      label={name}
                    />
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {videoOffered && (
              <ExportMenuItem
                disabled={!canExportVideo}
                onSelect={() => setVideoDialogOpen(true)}
                className="border-t border-gray-200 dark:border-gray-700"
                title={canExportVideo ? undefined : t('export.mediaPending')}
                icon={<Film className="w-4 h-4 text-gray-400 shrink-0" />}
                label={t('export.video')}
                description={t('export.videoDesc')}
              />
            )}
            {!canCopyCourse &&
            showViewerCopyHint({ isOwner, workbench: isWorkbenchEnabled(), scenes }) ? (
              // Someone else's course: how to make an editable copy of their own.
              <p
                data-testid="export-viewer-copy-hint"
                className="mx-2 mt-1 mb-1 max-w-[260px] border-t border-gray-200 pt-2 text-[11px] leading-snug text-gray-400 dark:border-gray-700 dark:text-gray-500"
              >
                {t('export.viewerCopyHint', {
                  zip: t('export.classroomZip'),
                  courses: t('workspace.nav.myCourses'),
                  importLabel: t('import.classroom'),
                })}
              </p>
            ) : null}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {courseIssues ? (
          <DropdownMenuItem
            data-testid="course-issues-menu-item"
            onSelect={() => {
              issuesRequested.current = true;
            }}
            className="cursor-pointer gap-2.5"
          >
            <ListChecks className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
            <span className="flex-1">{t('edit.issues.buttonLabel')}</span>
            {courseIssues.count > 0 ? (
              <span
                data-testid="course-issues-menu-count"
                className={cn(
                  'flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums text-white',
                  courseIssues.hasError ? 'bg-red-500' : 'bg-amber-500',
                )}
              >
                {courseIssues.count > 9 ? '9+' : courseIssues.count}
              </span>
            ) : null}
          </DropdownMenuItem>
        ) : null}
        {onEditGuide ? (
          <DropdownMenuItem
            data-testid="workspace-edit-guide"
            onSelect={onEditGuide}
            className="cursor-pointer gap-2.5"
          >
            <CircleHelp className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
            <span>{t('workspace.editGuide')}</span>
          </DropdownMenuItem>
        ) : null}
        {hostMenuItems.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            {hostMenuItems.map((item) => (
              <CourseHostMenuItem key={item.id} item={item} />
            ))}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  if (!showGlobalControls && !showCourseActions) {
    if (workbenchCluster) return workbenchCluster;
    return onToggleEditMode ? (
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-gray-600 dark:text-gray-300">
          {t('stage.editToggle')}
        </span>
        <Switch
          checked={editChecked}
          onCheckedChange={onToggleEditMode}
          disabled={!canEdit}
          aria-label={editChecked ? t('stage.doneEditing') : t('stage.editCourse')}
        />
      </div>
    ) : null;
  }

  // The groups go straight into the header, which spaces them (see
  // `CourseToolbar`): no wrapper of their own here.
  const hasCourseActions = Boolean(leading || makeOwnCourseHref || showCopyAction || moreMenu);
  return (
    <>
      {showGlobalControls ? (
        <div
          className={cn(
            'shrink-0 flex items-center gap-1 backdrop-blur-md shadow-sm rounded-full',
            compact
              ? 'bg-zinc-100/70 dark:bg-zinc-800/70 border border-zinc-200/60 dark:border-zinc-700/60 px-1.5 py-1'
              : 'bg-white/60 dark:bg-gray-800/60 border border-gray-100/50 dark:border-gray-700/50 px-2 py-1.5',
          )}
        >
          {/* Language — Radix DropdownMenu so its menu portals to body
            and never gets clipped by an ancestor's overflow-hidden. */}
          <LanguageSwitcher />

          {/* Theme — same Portal-backed DropdownMenu pattern. Non-modal keeps
            Radix from body scroll-locking a fixed-height classroom layout. */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                className="p-2 rounded-full text-gray-400 dark:text-gray-500 hover:bg-white dark:hover:bg-gray-700 hover:text-gray-800 dark:hover:text-gray-200 hover:shadow-sm transition-all group"
                aria-label={t('settings.theme')}
              >
                {theme === 'light' && <Sun className="w-4 h-4" />}
                {theme === 'dark' && <Moon className="w-4 h-4" />}
                {theme === 'system' && <Monitor className="w-4 h-4" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} className="min-w-[140px]">
              <DropdownMenuItem
                onSelect={() => setTheme('light')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'light' &&
                    'bg-purple-50 dark:bg-purple-900/20 text-purple-600 dark:text-purple-400',
                )}
              >
                <Sun className="w-4 h-4" />
                {t('settings.themeOptions.light')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setTheme('dark')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'dark' &&
                    'bg-purple-50 dark:bg-purple-900/20 text-purple-600 dark:text-purple-400',
                )}
              >
                <Moon className="w-4 h-4" />
                {t('settings.themeOptions.dark')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setTheme('system')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'system' &&
                    'bg-purple-50 dark:bg-purple-900/20 text-purple-600 dark:text-purple-400',
                )}
              >
                <Monitor className="w-4 h-4" />
                {t('settings.themeOptions.system')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Settings */}
          {!settingsHidden ? (
            <button
              onClick={() => setSettingsOpen(true)}
              className="p-2 rounded-full text-gray-400 dark:text-gray-500 hover:bg-white dark:hover:bg-gray-700 hover:text-gray-800 dark:hover:text-gray-200 hover:shadow-sm transition-all group"
              aria-label={t('settings.title')}
            >
              <Settings className="w-4 h-4 group-hover:rotate-90 transition-transform duration-500" />
            </button>
          ) : null}
        </div>
      ) : null}

      {hasCourseActions ? (
        <CourseToolbarGroup testId="classroom-course-actions">
          {leading}
          {/* Viewer course creation / copy actions:
          - Both `makeOwnCourseHref` and `showCopyAction`: single "Make your own course"
            dropdown offering "Copy to my courses" and "Create a new course".
          - Only `makeOwnCourseHref` (e.g., PBL or local-only without server persistence):
            direct Link with no dropdown.
          - Only `showCopyAction` (server persistence without workbench): standalone Copy button. */}
          {makeOwnCourseHref && showCopyAction ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="classroom-make-own-course"
                  disabled={copying}
                  title={copying ? t('classroom.copying') : t('stage.makeOwnCourseHint')}
                  aria-label={copying ? t('classroom.copying') : t('stage.makeOwnCourse')}
                  className={cn(
                    COURSE_TOOLBAR_LABELLED,
                    'inline-flex shrink-0 items-center gap-1.5 rounded-lg border text-[13px] font-medium transition-colors',
                    'border-violet-300/70 dark:border-violet-500/40 text-violet-600 dark:text-violet-300',
                    copying
                      ? 'opacity-60 cursor-not-allowed'
                      : 'hover:bg-violet-50 dark:hover:bg-violet-500/10 hover:border-violet-400 dark:hover:border-violet-400/70',
                    compact ? 'h-8 px-2 sm:px-2.5' : 'h-9 px-2 sm:px-3',
                  )}
                >
                  {copying ? (
                    <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles className="size-4 shrink-0" aria-hidden="true" />
                  )}
                  <span className="hidden sm:inline whitespace-nowrap">
                    {copying ? t('classroom.copying') : t('stage.makeOwnCourse')}
                  </span>
                  <ChevronDown className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-72 p-1.5 rounded-xl border border-gray-200/80 dark:border-gray-700/80 bg-white/95 dark:bg-gray-900/95 backdrop-blur-xl shadow-lg"
              >
                <DropdownMenuItem
                  data-testid="classroom-copy-course"
                  disabled={copying}
                  onSelect={() => {
                    void handleCopyCourse();
                  }}
                  className="cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2"
                >
                  {copying ? (
                    <Loader2
                      className="mt-0.5 size-4 shrink-0 animate-spin text-violet-500"
                      aria-hidden="true"
                    />
                  ) : (
                    <Copy
                      className="mt-0.5 size-4 shrink-0 text-violet-600 dark:text-violet-400"
                      aria-hidden="true"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium leading-snug text-gray-900 dark:text-gray-100">
                      {copying ? t('classroom.copying') : t('classroom.copyToMyCourses')}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-gray-500 dark:text-gray-400">
                      {t('classroom.copyToMyCoursesDesc')}
                    </div>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem
                  asChild
                  className="cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2"
                >
                  <Link href={makeOwnCourseHref} data-testid="classroom-create-new-course">
                    <Sparkles
                      className="mt-0.5 size-4 shrink-0 text-violet-600 dark:text-violet-400"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium leading-snug text-gray-900 dark:text-gray-100">
                        {t('stage.createNewCourse')}
                      </div>
                      <div className="mt-0.5 text-[11px] leading-snug text-gray-500 dark:text-gray-400">
                        {t('stage.createNewCourseDesc')}
                      </div>
                    </div>
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : makeOwnCourseHref ? (
            <Link
              href={makeOwnCourseHref}
              data-testid="classroom-make-own-course"
              title={t('stage.makeOwnCourseHint')}
              aria-label={t('stage.makeOwnCourse')}
              className={cn(
                COURSE_TOOLBAR_LABELLED,
                'inline-flex shrink-0 items-center gap-1.5 rounded-lg border text-[13px] font-medium transition-colors',
                'border-violet-300/70 dark:border-violet-500/40 text-violet-600 dark:text-violet-300',
                'hover:bg-violet-50 dark:hover:bg-violet-500/10 hover:border-violet-400 dark:hover:border-violet-400/70',
                compact ? 'h-8 px-2 sm:px-2.5' : 'h-9 px-2 sm:px-3',
              )}
            >
              <Sparkles className="size-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline whitespace-nowrap">{t('stage.makeOwnCourse')}</span>
            </Link>
          ) : showCopyAction ? (
            <button
              type="button"
              data-testid="classroom-copy-course"
              onClick={handleCopyCourse}
              disabled={copying}
              className={cn(
                COURSE_TOOLBAR_LABELLED,
                'inline-flex shrink-0 items-center gap-1.5 rounded-lg border text-[13px] font-medium transition-colors',
                'bg-white/60 dark:bg-gray-800/60 backdrop-blur-md',
                compact ? 'h-8 px-2 sm:px-2.5' : 'h-9 px-2 sm:px-3',
                copying
                  ? 'opacity-60 cursor-not-allowed border-gray-200 dark:border-gray-700 text-gray-400'
                  : 'border-gray-200/80 dark:border-gray-700/80 text-gray-700 dark:text-gray-200 hover:bg-white dark:hover:bg-gray-700 hover:border-gray-300 dark:hover:border-gray-600',
              )}
              title={copying ? t('classroom.copying') : t('classroom.copyToMyCourses')}
              aria-label={copying ? t('classroom.copying') : t('classroom.copyToMyCourses')}
            >
              {copying ? (
                <Loader2
                  className="size-4 animate-spin text-violet-500 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <Copy
                  className="size-4 text-gray-500 dark:text-gray-400 shrink-0"
                  aria-hidden="true"
                />
              )}
              <span className="hidden sm:inline whitespace-nowrap">
                {copying ? t('classroom.copying') : t('classroom.copyToMyCourses')}
              </span>
            </button>
          ) : null}
          {host?.primary ? <CourseHostAction action={host.primary} /> : null}
          {moreMenu}
        </CourseToolbarGroup>
      ) : null}
      {workbenchCluster}
      {editSwitch && editDisabled ? (
        <Tooltip>
          {/* The disabled switch takes no focus: its frame does, and says why. */}
          <TooltipTrigger asChild>
            <span
              role="group"
              aria-label={t('stage.editCourse')}
              tabIndex={0}
              className="inline-flex shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/40"
            >
              {editSwitch}
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom">{editDisabledHint}</TooltipContent>
        </Tooltip>
      ) : (
        editSwitch
      )}

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      {videoOffered && (
        <VideoExportDialog
          open={videoDialogOpen}
          onOpenChange={setVideoDialogOpen}
          onExport={exportAs}
        />
      )}
    </>
  );
}
