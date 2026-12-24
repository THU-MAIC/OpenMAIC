'use client';

/**
 * The knowledge base page (RFC #1716 §7): the material library, opened from
 * the foot of the rail, filling the main area. In the UI it is the Knowledge
 * base; code and APIs keep "material library" (§10).
 *
 * The shell mounts it only while `?view=library` is set and keeps the
 * conversation and classroom panes mounted, hidden, underneath it.
 *
 * One file-manager list (#1835 review): folders first, then the files in no
 * folder; a folder expands in place, one level deep, and pages on its own;
 * with a query, one flat list with each file's folder. A background refresh
 * keeps which folders are open (`useMaterialLibraryTree`). Three regions --
 * the header, the usage and the list -- and, below `md` where the rail is
 * gone, a compact header with the way back.
 *
 * Upload is ingest (§1): a file uploaded here becomes a source in no folder,
 * through the same request and admission as the composer's paperclip, but
 * without the composer's per-message cap -- that bounds one message's picks,
 * not the library, whose limits the server enforces.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Database,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Info,
  Library,
  LoaderCircle,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  extractionFailureDescription,
  type MaterialExtractionReasonCode,
  type MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';
import { toast } from 'sonner';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  extractionLabelKey,
  createLibraryFolder,
  deleteLibraryFolder,
  deleteLibraryMaterial,
  formatMaterialBytes,
  MATERIAL_NAME_MAX_LENGTH,
  materialLibraryErrorKey,
  materialLibraryWriteErrorKey,
  materialContentUrl,
  moveLibraryMaterial,
  parseLibraryMaterial,
  renameLibraryFolder,
  renameLibraryMaterial,
  stagedMaterialOfView,
  type LibraryFolder,
  type LibraryLimits,
  type LibraryMaterial,
  type MaterialExtractionStatus,
} from '@/lib/workbench/material-library-client';
import {
  useMaterialLibraryTree,
  type LibraryNodeKey,
  type LibraryNodeView,
  type MaterialLibraryTree,
} from '@/lib/workbench/use-material-library-tree';
import { validateFolderName } from '@/lib/utils/folder-name-validation';
import { StoragePanel, StoragePopover } from './StoragePanel';
import {
  DeleteDialog,
  LibraryItemMenu,
  menuIcons,
  type LibraryMenuItem,
} from './MaterialLibraryDialogs';
import { InlineName, newFolderName, type CommitCause } from './inline-name';
import { MaterialKindIcon } from '../material-kind';
import { useTreeDrag } from './use-tree-drag';
import { WORKBENCH_MATERIAL_ACCEPT } from '@/lib/workbench/material-upload-policy';
import { materialAttachable } from '@/lib/workbench/material-mention';
import {
  createMaterialUploadIdentityGate,
  scheduleMaterialUploadBatch,
  type MaterialUploadIdentityGate,
} from '@/lib/workbench/material-upload-scheduling';
import {
  uploadWorkbenchMaterial,
  WorkbenchMaterialUploadError,
  type WorkbenchMaterial,
} from '@/lib/workbench/session-store';

/** How long typing settles before the listing is asked again. */
const QUERY_DEBOUNCE_MS = 300;

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** A day for the "Date" column: month and day this year, the year too otherwise. */
export function formatLibraryDate(value: number | undefined, locale: string): string {
  if (value === undefined) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const thisYear = date.getFullYear() === new Date().getFullYear();
  try {
    return new Intl.DateTimeFormat(
      locale,
      thisYear
        ? { month: '2-digit', day: '2-digit' }
        : { year: 'numeric', month: '2-digit', day: '2-digit' },
    ).format(date);
  } catch {
    return date.toISOString().slice(thisYear ? 5 : 0, 10);
  }
}

const parsing = (status: MaterialExtractionStatus) => status === 'pending' || status === 'running';

/**
 * One icon set for the list (#1835 review §2): chevrons, folders and files
 * share a size, a stroke and a colour, so a row's slots line up.
 */
const ROW_ICON = {
  // One 20 px line: the icon sits on the name's first line, however it wraps.
  className: 'mt-0.5 size-4 shrink-0 text-[color:var(--ws-ink-mute)]',
  strokeWidth: 1.75,
  'aria-hidden': true,
} as const;

/** The chevron slot every row keeps: a folder's chevron, empty on a file. */
function RowChevron({ open }: { readonly open?: boolean }) {
  if (open === undefined) return <span className="mt-0.5 size-4 shrink-0" aria-hidden="true" />;
  return open ? <ChevronDown {...ROW_ICON} /> : <ChevronRight {...ROW_ICON} />;
}

function MaterialIcon({ mime, name }: { readonly mime?: string; readonly name?: string }) {
  return (
    <MaterialKindIcon
      mime={mime}
      name={name}
      strokeWidth={ROW_ICON.strokeWidth}
      className={ROW_ICON.className}
    />
  );
}

/** A folder: the product's accent, filled lightly, open while its files show. */
function FolderIcon({ open }: { readonly open?: boolean }) {
  const Icon = open ? FolderOpen : Folder;
  return (
    <Icon
      {...ROW_ICON}
      className="mt-0.5 size-4 shrink-0 fill-[color:var(--ws-accent-wash)] text-[color:var(--ws-accent)]"
    />
  );
}

/**
 * A known reason's label and explanation; the explanation states the numbers
 * the refusal carried (or the extractor's own limit), and drops a number the
 * service did not say.
 */
function failureCopyOf(
  reasonCode: MaterialExtractionReasonCode,
  reasonValues?: MaterialExtractionReasonValues,
): { label: string; description: string; values?: Record<string, number> } {
  const { key, values } = extractionFailureDescription(reasonCode, reasonValues);
  return {
    label: `workspace.knowledgeBase.failure.${reasonCode}.label`,
    description: `workspace.knowledgeBase.failure.${reasonCode}.${key}`,
    ...(Object.keys(values).length ? { values } : {}),
  };
}

/** Only known reasons get a user explanation; diagnostic text never enters the row. */
const STATUS_TONE = {
  done: {
    chip: 'bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-300',
    dot: 'bg-[color:var(--ws-live)]',
  },
  parsing: {
    chip: 'bg-[color:var(--ws-accent-wash)] text-[color:var(--ws-accent)]',
    dot: '',
  },
  failed: {
    chip: 'bg-rose-500/10 text-rose-600 dark:bg-rose-400/10 dark:text-rose-300',
    dot: 'bg-[color:var(--ws-fail)]',
  },
  idle: {
    chip: 'bg-[color:var(--ws-tint)] text-[color:var(--ws-ink-soft)]',
    dot: 'bg-[color:var(--ws-ink-faint)]',
  },
} as const;

function StatusLabel({
  material,
  t,
  testId,
  compact = false,
}: {
  readonly material: LibraryMaterial;
  readonly t: Translate;
  readonly testId?: string;
  /** The smaller chip of a narrow row's details line. */
  readonly compact?: boolean;
}) {
  const { status, reasonCode } = material.extraction;
  const failure =
    status === 'failed' && reasonCode
      ? failureCopyOf(reasonCode, material.extraction.reasonValues)
      : undefined;
  const tone =
    STATUS_TONE[
      parsing(status)
        ? 'parsing'
        : status === 'failed'
          ? 'failed'
          : status === 'done'
            ? 'done'
            : 'idle'
    ];
  return (
    <span
      data-testid={testId}
      data-status={status}
      className={cn(
        // A chip: its colour says the state at a glance, its words say which.
        'inline-flex max-w-full items-center gap-1.5 rounded-full font-medium leading-none',
        compact ? 'h-5 px-1.5 text-[11px]' : 'h-6 px-2 text-[12px]',
        failure && (compact ? 'pr-0' : 'pr-0.5'),
        tone.chip,
      )}
    >
      {parsing(status) ? (
        <LoaderCircle
          data-testid={testId ? `${testId}-spinner` : undefined}
          className="size-3 shrink-0 animate-spin"
          aria-hidden="true"
        />
      ) : (
        <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', tone.dot)} />
      )}
      <span className="truncate">{t(extractionLabelKey(status, reasonCode))}</span>
      {failure ? (
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-ws-no-drag=""
              aria-label={t('workspace.knowledgeBase.failure.more', { reason: t(failure.label) })}
              className={cn(
                'inline-flex shrink-0 items-center justify-center rounded-full opacity-80 transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1',
                compact ? 'size-5' : 'size-6',
              )}
            >
              <Info className="size-3.5" aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            aria-label={t(failure.label)}
            className="max-w-[calc(100vw-2rem)] text-sm"
            collisionPadding={16}
          >
            {t(failure.description, failure.values)}
          </PopoverContent>
        </Popover>
      ) : null}
    </span>
  );
}

/**
 * One group (#1835 review §2): "Used 781.7 KB of 2 GB · 1 of 100 files" and a
 * short bar beside it. The pool quota is the separate line below it.
 */
function Usage({
  limits,
  locale,
  t,
}: {
  readonly limits: LibraryLimits;
  readonly locale: string;
  readonly t: Translate;
}) {
  const share =
    limits.maxTotalBytes > 0
      ? Math.min(1, Math.max(0, limits.usedBytes / limits.maxTotalBytes))
      : 0;
  const summary = t('workspace.knowledgeBase.usage.summary', {
    used: formatMaterialBytes(limits.usedBytes, locale),
    max: formatMaterialBytes(limits.maxTotalBytes, locale),
    count: limits.usedCount,
    maxCount: limits.maxCount,
  });
  return (
    <div data-testid="kb-usage" className={USAGE_CELL}>
      <span className="flex min-w-0 items-start gap-2.5">
        <HardDrive className={USAGE_ICON} strokeWidth={1.75} aria-hidden="true" />
        <span
          data-testid="kb-usage-summary"
          className="min-w-0 text-[13px] font-medium leading-5 text-[color:var(--ws-ink)]"
        >
          {summary}
        </span>
      </span>
      <div
        role="progressbar"
        aria-label={summary}
        aria-valuemin={0}
        aria-valuemax={limits.maxTotalBytes}
        aria-valuenow={limits.usedBytes}
        data-testid="kb-usage-bar"
        className={USAGE_TRACK}
      >
        <UsageFill share={share} used={limits.usedBytes} />
      </div>
    </div>
  );
}

/** One cell of the usage panel: its line, and its bar under it, full width. */
const USAGE_CELL = 'flex min-w-0 flex-col justify-center gap-2.5 px-4 py-3.5';
const USAGE_ICON = 'mt-0.5 size-4 shrink-0 text-[color:var(--ws-ink-mute)]';
const USAGE_TRACK = 'ml-[26px] h-1.5 overflow-hidden rounded-full bg-[color:var(--ws-tint-strong)]';

/**
 * A bar's fill. Anything stored shows at least a sliver, so a small library
 * does not read as an empty one. The knowledge base allowance turns to the
 * failure colour at 90% by itself; the pool cell passes the tone its state
 * picked, so that its bar and its text always agree.
 */
const FILL_COLOR = {
  normal: 'bg-[color:var(--ws-accent)]',
  near: 'bg-[color:var(--ws-warn)]',
  full: 'bg-[color:var(--ws-fail)]',
} as const;

function UsageFill({
  share,
  used,
  tone = share >= 0.9 ? 'full' : 'normal',
}: {
  readonly share: number;
  readonly used: number;
  readonly tone?: keyof typeof FILL_COLOR;
}) {
  return (
    <div
      className={cn('h-full rounded-full transition-[width] duration-300', FILL_COLOR[tone])}
      style={{ width: used > 0 ? `max(${share * 100}%, 6px)` : '0%' }}
    />
  );
}

/** Where the owner's pool usage stands against its quota. */
type PoolState = 'normal' | 'near' | 'full' | 'at-limit';

/** The share of the quota at which the cell starts to warn, and at which it turns to the failure colour. */
const POOL_WARN_SHARE = 0.8;
const POOL_FULL_SHARE = 0.9;

function poolStateOf(used: number, quota: number | null): PoolState {
  if (quota === null || quota <= 0) return 'normal';
  if (used >= quota) return 'at-limit';
  if (used >= quota * POOL_FULL_SHARE) return 'full';
  if (used >= quota * POOL_WARN_SHARE) return 'near';
  return 'normal';
}

/** What the cell says under its usage line in each warning state, and in which colour. */
const POOL_STATUS = {
  near: {
    tone: 'near' as const,
    text: 'workspace.knowledgeBase.usage.nearLimit',
    action: 'workspace.knowledgeBase.usage.viewUsage',
    Icon: AlertTriangle,
  },
  full: {
    tone: 'full' as const,
    text: 'workspace.knowledgeBase.usage.full',
    action: 'workspace.knowledgeBase.usage.manageStorage',
    Icon: AlertTriangle,
  },
  'at-limit': {
    tone: 'full' as const,
    text: 'workspace.knowledgeBase.usage.atLimit',
    action: 'workspace.knowledgeBase.usage.manageStorage',
    Icon: Info,
  },
} as const;

const STATUS_INK = {
  near: 'text-[color:var(--ws-warn-ink)]',
  full: 'text-[color:var(--ws-fail-ink)]',
} as const;

/**
 * The pool, which the usage above does not cover (RFC #1716 §8): every file
 * the owner keeps in storage -- uploads, extracted text and images, course
 * media -- counted separately. The cell is the entry to the storage panel,
 * where the owner sees what holds the bytes and deletes a course to free them
 * (#2634; #2632 hid the cell until such a panel existed).
 *
 * One thin bar, in three states. Each warning state also says so in words,
 * because colour alone is not a state for a screen reader or for a reader who
 * cannot tell the colours apart. Without a pool quota the cell shows the usage
 * and never warns; without pool usage from the server it is not shown.
 */
function FileStorage({
  limits,
  locale,
  t,
  onDeleteCourse,
  onChanged,
}: {
  readonly limits: LibraryLimits;
  readonly locale: string;
  readonly t: Translate;
  readonly onDeleteCourse: (courseId: string) => Promise<boolean>;
  /** A course was deleted from the storage panel, so these limits are stale. */
  readonly onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!Number.isFinite(limits.assetUsedBytes)) return null;
  const used = limits.assetUsedBytes;
  const quota = limits.assetQuotaBytes;
  const usedText = formatMaterialBytes(used, locale);
  const text = quota
    ? t('workspace.knowledgeBase.usage.fileStorage', {
        used: usedText,
        max: formatMaterialBytes(quota, locale),
      })
    : t('workspace.knowledgeBase.usage.fileStorageUnlimited', { used: usedText });
  const share = quota ? Math.min(1, Math.max(0, used / quota)) : 0;
  const state = poolStateOf(used, quota);
  const status = state === 'normal' ? null : POOL_STATUS[state];
  return (
    <StoragePopover
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button
          type="button"
          data-testid="kb-file-storage"
          className={cn(
            USAGE_CELL,
            'border-t border-[color:var(--ws-line-soft)] text-left transition-colors hover:bg-[color:var(--ws-tint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ws-accent)] focus-visible:ring-inset sm:border-l sm:border-t-0',
          )}
        >
          <span className="flex min-w-0 items-start gap-2.5">
            <Database className={USAGE_ICON} strokeWidth={1.75} aria-hidden="true" />
            <span className="min-w-0 text-[12px] leading-5 text-[color:var(--ws-ink-mute)]">
              {text}
            </span>
          </span>
          {status ? (
            <span
              data-testid="kb-file-storage-status"
              className={cn(
                'flex min-w-0 items-start gap-1.5 pl-[26px] text-[12px] leading-[18px]',
                STATUS_INK[status.tone],
              )}
            >
              <status.Icon
                className="mt-px size-3.5 shrink-0"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span>
                {t(status.text)}{' '}
                <span className="whitespace-nowrap underline underline-offset-2">
                  {t(status.action)}
                </span>
              </span>
            </span>
          ) : null}
          {/* Without a quota there is nothing to fill; the room stays, so the cells line up. */}
          {quota ? (
            <span
              role="progressbar"
              aria-label={text}
              aria-valuemin={0}
              aria-valuemax={quota}
              aria-valuenow={used}
              className={USAGE_TRACK}
            >
              <UsageFill share={share} used={used} tone={status ? status.tone : 'normal'} />
            </span>
          ) : (
            <span className="h-1.5" aria-hidden="true" />
          )}
        </button>
      }
    >
      <StoragePanel
        limits={limits}
        onDeleteCourse={onDeleteCourse}
        onChanged={onChanged}
        onManageMaterials={() => setOpen(false)}
      />
    </StoragePopover>
  );
}

interface UploadEntry {
  readonly id: string;
  readonly name: string;
  readonly material?: WorkbenchMaterial;
  /** Why it failed; absent while it is still uploading. */
  readonly error?: string;
}

/**
 * The page's own uploads: each file is a row until it is stored (then the
 * listing shows it) or fails (then the row says why, until dismissed). Either
 * way the list is read again once the file is done.
 * Uploads are not cancelled by leaving the page; their rows go with it.
 */
function useLibraryUploads(onUploaded: () => void) {
  const { t, locale } = useI18n();
  const [entries, setEntries] = useState<readonly UploadEntry[]>([]);
  const gate = useRef<MaterialUploadIdentityGate | null>(null);
  const sequence = useRef(0);

  const start = (files: readonly File[]) => {
    if (files.length === 0) return;
    // The first upload of a fresh identity waits for its cookie (see
    // `scheduleMaterialUploadBatch`), exactly as the composer's do.
    gate.current ??= createMaterialUploadIdentityGate();
    const jobs = files.map((file) => ({
      file,
      entry: { id: `upload-${(sequence.current += 1)}`, name: file.name },
    }));
    setEntries((current) => [...current, ...jobs.map((job) => job.entry)]);
    void scheduleMaterialUploadBatch(gate.current, jobs, async ({ file, entry }) => {
      try {
        const material = await uploadWorkbenchMaterial(file);
        setEntries((current) =>
          current.map((item) => (item.id === entry.id ? { ...item, material } : item)),
        );
        return true;
      } catch (error) {
        const message =
          error instanceof WorkbenchMaterialUploadError
            ? error.userMessage(t, locale)
            : error instanceof Error
              ? error.message
              : t('workbench.material.uploadFailed', { name: file.name });
        setEntries((current) =>
          current.map((item) => (item.id === entry.id ? { ...item, error: message } : item)),
        );
        return false;
      } finally {
        // Whatever the answer: a failed one can still follow a stored file,
        // and only the listing can say which.
        onUploaded();
      }
    });
  };

  return {
    entries,
    start,
    dismiss: (id: string) => setEntries((current) => current.filter((item) => item.id !== id)),
  };
}

/** Where a file's name stops before its extension, for selecting it. */
const nameStemEnd = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? dot : name.length;
};

/**
 * Rows share one grid once the list itself is wide enough -- a container
 * query, not the window: the rail and the page's padding take their share,
 * so a 768 px window leaves the list far narrower than `md` implies. Below it
 * a row is the name with the state, size and date under it, and the ⋯
 * beside. The menu is the last child either way, so each row has one. A
 * search has one column more, so it waits for a wider list.
 */
/**
 * The column names stay at the top of the page's scroller while a long list
 * scrolls under them (#1835 review §6), on an opaque ground (the surface
 * over the canvas) so no row shows through. Only the grid has them: below
 * it each row says what it is, and nothing sticks.
 */
const STICKY_HEADER =
  'sticky top-0 z-10 hidden border-b border-[color:var(--ws-line)] [background:linear-gradient(var(--ws-tint),var(--ws-tint)),linear-gradient(var(--ws-surface),var(--ws-surface)),var(--ws-canvas-top)] px-4 py-2.5 text-[12px] font-medium text-[color:var(--ws-ink-mute)]';

/** Hairlines between rows, lighter than the card's own edge. */
const LIST_RULES = 'divide-y divide-[color:var(--ws-line-soft)]';

/** Every row: room to breathe, and the pointer's row lit (the rail's hover tint). */
const ROW =
  'flex min-w-0 items-start gap-2.5 px-4 py-2.5 transition-colors duration-100 hover:bg-[color:var(--ws-tint)]';

const LAYOUT = {
  tree: {
    row: `${ROW} @2xl:grid @2xl:items-center @2xl:gap-3`,
    columns: '@2xl:grid-cols-[minmax(0,1fr)_14rem_5.5rem_5.5rem_2rem]',
    cell: 'hidden truncate text-[12px] tabular-nums text-[color:var(--ws-ink-mute)] @2xl:block',
    narrowOnly: '@2xl:hidden',
    wideOnly: 'hidden min-w-0 items-center @2xl:flex',
    menu: 'ws-kb-row-menu shrink-0 @2xl:flex @2xl:justify-end',
    /** A folder's name takes the status column too; its count is in Size. */
    nameSpan: '@2xl:col-span-2',
    header: `${STICKY_HEADER} @2xl:grid @2xl:gap-3`,
  },
  search: {
    row: `${ROW} @3xl:grid @3xl:items-center @3xl:gap-3`,
    columns: '@3xl:grid-cols-[minmax(0,1fr)_9rem_14rem_5.5rem_5.5rem_2rem]',
    cell: 'hidden truncate text-[12px] tabular-nums text-[color:var(--ws-ink-mute)] @3xl:block',
    narrowOnly: '@3xl:hidden',
    wideOnly: 'hidden min-w-0 items-center @3xl:flex',
    menu: 'ws-kb-row-menu shrink-0 @3xl:flex @3xl:justify-end',
    header: `${STICKY_HEADER} @3xl:grid @3xl:gap-3`,
  },
} as const;

export function MaterialLibraryPage({
  onChatWithMaterial,
  onLeave,
  onDeleteCourse,
  locate = null,
}: {
  /** Start a conversation with this source staged (the shell decides where). */
  readonly onChatWithMaterial: (material: WorkbenchMaterial) => void;
  /** Leave the page for what it covers (the compact header's way back). */
  readonly onLeave: () => void;
  /** Delete a course from the storage panel: the workspace's own delete, which also closes its tab. */
  readonly onDeleteCourse: (courseId: string) => Promise<boolean>;
  /**
   * A source to open the page on (the workspace search picked it): the page
   * searches for its name and brings its row into view, marked. A new `key`
   * locates again.
   */
  readonly locate?: {
    readonly key: number;
    readonly materialId: string;
    readonly name: string;
  } | null;
}) {
  const { t, locale } = useI18n();
  const [queryInput, setQueryInput] = useState('');
  /** The query the list is read for: settled while typing, cleared at once. */
  const [query, setQuery] = useState('');
  useEffect(() => {
    const value = queryInput.trim();
    if (!value) return;
    const timer = setTimeout(() => setQuery(value), QUERY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [queryInput]);
  const changeQuery = (value: string) => {
    setQueryInput(value);
    setLocatedId(null);
    if (!value.trim()) setQuery('');
  };

  // A located source: its name becomes the search (at once, not after the
  // typing pause), and its row is marked until something else is searched.
  const [locatedKey, setLocatedKey] = useState<number | null>(null);
  const [locatedId, setLocatedId] = useState<string | null>(null);
  const locateScrollOwed = useRef(false);
  if (locate && locate.key !== locatedKey) {
    setLocatedKey(locate.key);
    setLocatedId(locate.materialId);
    setQueryInput(locate.name);
    setQuery(locate.name.trim());
    locateScrollOwed.current = true;
  }

  const fileInput = useRef<HTMLInputElement>(null);
  // The page's own changes read the list again (§7) -- but only while the
  // page is still there: an upload or a write can answer after the teacher
  // left, and then there is nothing to refresh.
  const reloadIfMounted = useRef<MaterialLibraryTree['reload']>(() => {});
  const uploads = useLibraryUploads(() => reloadIfMounted.current());
  const tree = useMaterialLibraryTree({ query });
  useEffect(() => {
    reloadIfMounted.current = tree.reload;
    return () => {
      reloadIfMounted.current = () => {};
    };
  }, [tree.reload]);
  const limitsId = useId();

  // ── Focus ───────────────────────────────────────────────────────────
  // The control a dialog was opened from: the focus goes back to it when the
  // dialog closes, or to the heading once it is gone with its item -- at once
  // for a deletion, or when the list read after the change drops it (a source
  // moved out of an expanded folder, renamed out of the search).
  const opener = useRef<HTMLElement | null>(null);
  const returnedTo = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // The located row, once the search has listed it: into view, its ⋯ focused.
  useEffect(() => {
    if (!locateScrollOwed.current || !locatedId) return;
    const row = list.current?.querySelector<HTMLElement>(
      `[data-testid="kb-material-${locatedId}"]`,
    );
    if (!row) return;
    locateScrollOwed.current = false;
    row.scrollIntoView?.({ block: 'center' });
    list.current
      ?.querySelector<HTMLElement>(`[data-testid="kb-material-menu-${locatedId}"]`)
      ?.focus({ preventScroll: true });
  });
  const openFrom = (open: () => void) => (trigger: HTMLElement | null) => {
    opener.current = trigger;
    open();
  };
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const target = opener.current;
    opener.current = null;
    if (target?.isConnected) {
      target.focus();
      returnedTo.current = target;
    } else {
      heading.current?.focus();
    }
  };
  /**
   * A folder just created, to show once the list has it: the focus goes to
   * it when its row appears, only if the teacher has not moved on meanwhile
   * -- the focus is still on the new-folder row, or nowhere (the row just
   * closed). A taken name is not a creation: nothing is pointed at.
   */
  const reveal = useRef<{ readonly folderId: string | null } | null>(null);
  useEffect(() => {
    // Stop following this creation once focus leaves its row, even if that
    // other control later disappears and focus returns to the body.
    const movedOn = (event: FocusEvent) => {
      if (
        event.target instanceof Element &&
        !event.target.closest('[data-testid="kb-new-folder-row"]')
      ) {
        reveal.current = null;
      }
    };
    document.addEventListener('focusin', movedOn);
    return () => {
      document.removeEventListener('focusin', movedOn);
      reveal.current = null;
    };
  }, []);
  const folderToggle = (folderId: string) =>
    list.current?.querySelector<HTMLElement>(`[data-testid="kb-folder-toggle-${folderId}"]`) ??
    null;
  const focusIsFree = () => {
    const active = document.activeElement;
    return (
      active === null ||
      active === document.body ||
      (active instanceof Element && active.closest('[data-testid="kb-new-folder-row"]') !== null)
    );
  };
  const revealArrived = () => {
    const pending = reveal.current;
    if (!pending || !pending.folderId) return;
    if (!focusIsFree()) {
      // The teacher went elsewhere (typed a search, opened something): drop it.
      reveal.current = null;
      return;
    }
    const toggle = folderToggle(pending.folderId);
    if (!toggle) return;
    reveal.current = null;
    toggle.scrollIntoView?.({ block: 'nearest' });
    toggle.focus();
  };
  /** The row control an ended edit gives the focus back to, once rendered. */
  const editHome = useRef<string | null>(null);
  useEffect(() => {
    revealArrived();
    const home = editHome.current;
    editHome.current = null;
    const back = home ? list.current?.querySelector<HTMLElement>(`[data-testid="${home}"]`) : null;
    if (back && (document.activeElement === null || document.activeElement === document.body)) {
      back.focus();
      // Followed like a dialog's opener: gone with its row, the heading takes it.
      returnedTo.current = back;
    }
    const target = returnedTo.current;
    if (!target) return;
    if (target.isConnected) {
      // The teacher moved on: stop following it.
      if (document.activeElement !== target) returnedTo.current = null;
      return;
    }
    returnedTo.current = null;
    if (document.activeElement === null || document.activeElement === document.body) {
      // The row left the view: return to the heading.
      heading.current?.focus();
    }
  });

  // ── Scroll position ─────────────────────────────────────────────────
  // A refresh that adds or drops rows above the viewport must not move what
  // the teacher is looking at. Native scroll anchoring differs across engines,
  // so the page anchors by hand and turns the native one off:
  // the first row in view is remembered with its offset, and after each
  // render the scroll moves by however far that row went.
  const scroller = useRef<HTMLElement>(null);
  const scrollAnchor = useRef<{ readonly row: Element; readonly top: number } | null>(null);
  const rememberScrollAnchor = () => {
    const main = scroller.current;
    const rows = list.current;
    if (!main || !rows || main.scrollTop <= 0) {
      // At the very top there is nothing to hold: new rows above show.
      scrollAnchor.current = null;
      return;
    }
    const viewTop = main.getBoundingClientRect().top;
    for (const row of rows.querySelectorAll('[data-kb-row]')) {
      const box = row.getBoundingClientRect();
      if (box.bottom > viewTop) {
        scrollAnchor.current = { row, top: box.top - viewTop };
        return;
      }
    }
    scrollAnchor.current = null;
  };
  useEffect(() => {
    const main = scroller.current;
    if (!main) return;
    main.addEventListener('scroll', rememberScrollAnchor, { passive: true });
    return () => main.removeEventListener('scroll', rememberScrollAnchor);
    // The listener reads refs only.
  }, []);
  useLayoutEffect(() => {
    const main = scroller.current;
    const held = scrollAnchor.current;
    if (main && held?.row.isConnected) {
      const moved =
        held.row.getBoundingClientRect().top - main.getBoundingClientRect().top - held.top;
      if (moved !== 0) main.scrollTop += moved;
    }
    rememberScrollAnchor();
  });

  // ── New folder, in a row of the list ────────────────────────────────
  const newFolderButton = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState<{
    /** One per draft: an answer is only its own draft's. */
    readonly id: number;
    readonly name: string;
    readonly error: string | null;
    readonly busy: boolean;
  } | null>(null);
  const creationSeq = useRef(0);
  const startCreating = () => {
    // One creation at a time: the row is busy until the server answers.
    if (creating?.busy) return;
    reveal.current = null;
    // A folder goes into the tree: leave a search for it, by the teacher's hand.
    changeQuery('');
    creationSeq.current += 1;
    setCreating({
      id: creationSeq.current,
      name: newFolderName(t('workspace.knowledgeBase.folder.new'), tree.folders),
      error: null,
      busy: false,
    });
  };
  const cancelCreating = (focusBack: boolean) => {
    reveal.current = null;
    setCreating(null);
    if (focusBack) newFolderButton.current?.focus();
  };
  const checkFolderName = (name: string) => {
    const checked = validateFolderName(name);
    if (checked.ok) return null;
    return checked.kind === 'empty'
      ? 'workspace.knowledgeBase.error.folderNameEmpty'
      : 'workspace.knowledgeBase.error.folderNameTooLong';
  };
  const commitCreating = async (typed: string, cause: CommitCause) => {
    const draft = creating;
    if (!draft || draft.busy) return;
    const name = typed.trim();
    // An empty name cancels, as Escape does.
    if (!name) return cancelCreating(cause === 'enter');
    const hint = checkFolderName(name);
    if (hint) {
      setCreating({ ...draft, error: hint });
      return;
    }
    const own = (change: (current: NonNullable<typeof creating>) => typeof creating) =>
      setCreating((current) => (current?.id === draft.id ? change(current) : current));
    // Left by a blur, the teacher has moved on (WebKit leaves a click's focus
    // on the body): only an Enter's creation takes the focus to its row.
    reveal.current = cause === 'enter' ? { folderId: null } : null;
    setCreating({ ...draft, busy: true, error: null });
    try {
      const folderId = await createLibraryFolder(name);
      own(() => null);
      if (reveal.current) reveal.current = { folderId };
    } catch (error) {
      reveal.current = null;
      own((current) => ({ ...current, busy: false, error: materialLibraryWriteErrorKey(error) }));
    } finally {
      reloadIfMounted.current();
    }
  };

  // ── Organizing (RFC #1716 §5) ───────────────────────────────────────
  // Deletion is page-only, after confirmation (RFC #1716 §5, §4).
  type DeleteRequest =
    | { readonly kind: 'material'; readonly material: LibraryMaterial }
    | { readonly kind: 'folder'; readonly folder: LibraryFolder };
  const [deleting, setDeleting] = useState<DeleteRequest | null>(null);

  /** One write; the list is read again whatever it answered (§7). */
  const write = async (action: () => Promise<void>): Promise<string | null> => {
    try {
      await action();
      return null;
    } catch (error) {
      return materialLibraryWriteErrorKey(error);
    } finally {
      reloadIfMounted.current();
    }
  };
  const checkMaterialName = (name: string) => {
    const trimmed = name.trim();
    return trimmed.length === 0 || trimmed.length > MATERIAL_NAME_MAX_LENGTH
      ? 'workspace.knowledgeBase.error.invalidName'
      : null;
  };

  // ── Renaming, in place ──────────────────────────────────────────────
  interface Renaming {
    /** One per edit: an answer is only its own edit's. */
    readonly id: number;
    readonly kind: 'material' | 'folder';
    readonly targetId: string;
    /** The name when the edit began. */
    readonly name: string;
    /**
     * What is typed so far. The page keeps it, not the field: a run moving
     * the file between shown lists (the top level, an open folder) mounts
     * its row, and the field, anew.
     */
    readonly draft: string;
    /** Where the caret or selection was in it, once the field reported it. */
    readonly caret: readonly [number, number] | null;
    /** The field had the focus: a new row takes it again; one the teacher left, not. */
    readonly focused: boolean;
    /** How the attempt being answered was asked (an Enter's refusal takes the focus back). */
    readonly cause: CommitCause | null;
    /** The view the row was in: the tree or the results. */
    readonly mode: MaterialLibraryTree['mode'];
    readonly busy: boolean;
    readonly error: string | null;
  }
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const renamingNow = useRef<number | null>(null);
  const renameSeq = useRef(0);
  const startRenaming = (kind: Renaming['kind'], targetId: string, name: string) => {
    renameSeq.current += 1;
    renamingNow.current = renameSeq.current;
    setRenaming({
      id: renameSeq.current,
      kind,
      targetId,
      name,
      draft: name,
      caret: null,
      focused: true,
      cause: null,
      mode: tree.mode,
      busy: false,
      error: null,
    });
  };
  const ownRename = (id: number, change: (current: Renaming) => Renaming | null) =>
    setRenaming((current) => (current?.id === id ? change(current) : current));
  /** The focus is the edit's to place: still in its field, or nowhere. */
  const focusInEdit = () => {
    const active = document.activeElement;
    return (
      active === null ||
      active === document.body ||
      (active instanceof HTMLElement && active.dataset.kbInlineName !== undefined)
    );
  };
  const endRenaming = (edit: Renaming, focusBack: boolean) => {
    if (renamingNow.current === edit.id) renamingNow.current = null;
    ownRename(edit.id, () => null);
    // Back to the row: a folder's toggle, a file's ⋯.
    if (focusBack) {
      editHome.current =
        edit.kind === 'folder'
          ? `kb-folder-toggle-${edit.targetId}`
          : `kb-material-menu-${edit.targetId}`;
    }
  };
  const commitRenaming = async (edit: Renaming, typed: string, cause: CommitCause) => {
    if (edit.busy) return;
    const name = typed.trim();
    // An empty or unchanged name asks nothing.
    if (!name || name === edit.name) return endRenaming(edit, cause === 'enter');
    // Files may share a name (several versions of a handout); folders are the server's to refuse.
    const hint = edit.kind === 'material' ? checkMaterialName(name) : checkFolderName(name);
    if (hint) {
      ownRename(edit.id, (current) => ({ ...current, error: hint }));
      return;
    }
    ownRename(edit.id, (current) => ({ ...current, busy: true, error: null, cause }));
    const refusal = await write(() =>
      edit.kind === 'material'
        ? renameLibraryMaterial(edit.targetId, name)
        : renameLibraryFolder(edit.targetId, name),
    );
    if (renamingNow.current !== edit.id) {
      // A newer edit took over: it stays as it is; a refusal is still said.
      if (refusal) toast.error(t(refusal));
      return;
    }
    if (refusal) ownRename(edit.id, (current) => ({ ...current, busy: false, error: refusal }));
    else endRenaming(edit, cause === 'enter' && focusInEdit());
  };
  // The edited row is no longer shown: the edit ends. Only a folder gone
  // from the folders (all of them are listed) is said to be gone; a file can
  // leave its view without being deleted (moved into a closed folder, the
  // search typed or cleared), and a rename answered 404 says so itself. While
  // an answer is awaited, that answer decides.
  useEffect(() => {
    if (!renaming) return;
    const end = () => {
      renamingNow.current = null;
      setRenaming(null);
    };
    if (renaming.mode !== tree.mode) return end();
    if (renaming.busy) return;
    if (renaming.kind === 'folder') {
      if (tree.folders.some((folder) => folder.id === renaming.targetId)) return;
      end();
      toast.error(t('workspace.knowledgeBase.error.gone'));
      return;
    }
    const nodes =
      tree.mode === 'search'
        ? [tree.results]
        : [tree.root, ...tree.expanded.map((id) => tree.folder(id))];
    if (
      nodes.some((node) =>
        node?.files.some((material) => material.materialId === renaming.targetId),
      )
    ) {
      return;
    }
    end();
  }, [renaming, tree, t]);
  const renameField = (edit: Renaming, label: string, selectEnd?: number) => (
    <InlineName
      key={edit.id}
      testId="kb-rename-input"
      errorTestId="kb-rename-error"
      label={label}
      initialName={edit.draft}
      // At first the name (a file's up to its extension); in a new row, the
      // caret or selection where it was, so typing goes on where it left off.
      selection={edit.caret ?? [0, selectEnd ?? edit.name.length]}
      maxLength={edit.kind === 'material' ? MATERIAL_NAME_MAX_LENGTH : undefined}
      busy={edit.busy}
      error={edit.error ? t(edit.error) : null}
      onEdit={(value) =>
        ownRename(edit.id, (current) => ({ ...current, draft: value, error: null }))
      }
      onCaret={(caret) => ownRename(edit.id, (current) => ({ ...current, caret }))}
      onFocusChange={(focused) =>
        ownRename(edit.id, (current) =>
          current.focused === focused ? current : { ...current, focused },
        )
      }
      takeFocus={edit.focused}
      cause={edit.cause ?? undefined}
      onCommit={(name, cause) => void commitRenaming(edit, name, cause)}
      onCancel={() => endRenaming(edit, true)}
    />
  );

  const moving = useRef(new Set<string>());
  const drag = useTreeDrag({
    scrollRef: scroller,
    onHoverFolder: (folderId) => tree.expand(folderId),
    onMoveToFolder: (materialId, destination) => {
      if (moving.current.has(materialId)) return;
      const row =
        tree.root.files.find((file) => file.materialId === materialId) ??
        tree.results.files.find((file) => file.materialId === materialId) ??
        tree.folders
          .flatMap((folder) => tree.folder(folder.id)?.files ?? [])
          .find((file) => file.materialId === materialId);
      const folderId = destination ?? null;
      if (!row || row.folderId === folderId) return;
      moving.current.add(materialId);
      void write(() => moveLibraryMaterial(materialId, folderId)).then((error) => {
        moving.current.delete(materialId);
        if (error) toast.error(t(error));
      });
    },
  });

  const materialMenu = (material: LibraryMaterial) => {
    const items: LibraryMenuItem[] = [
      ...(material.extraction.status === 'idle' || material.extraction.status === 'failed'
        ? [
            {
              id: 'parse',
              label: t(
                material.extraction.status === 'failed'
                  ? 'workspace.knowledgeBase.actions.reparse'
                  : 'workspace.knowledgeBase.actions.parse',
              ),
              icon: menuIcons.parse,
              onSelect: openFrom(() => {
                // The menu itself restores its trigger; keep the existing refresh fallback.
                returnedTo.current = opener.current;
                opener.current = null;
                void write(() => parseLibraryMaterial(material.materialId)).then((error) => {
                  if (error) toast.error(t(error));
                });
              }),
            },
          ]
        : []),
      {
        // Inline types open in the tab; everything else downloads.
        id: 'open',
        label: t(
          material.opensInline
            ? 'workspace.knowledgeBase.actions.open'
            : 'workspace.knowledgeBase.actions.downloadOriginal',
        ),
        icon: material.opensInline ? menuIcons.open : menuIcons.download,
        href: materialContentUrl(material.materialId),
        onSelect: () => {},
      },
      {
        id: 'chat',
        label: t('workspace.knowledgeBase.actions.chat'),
        icon: menuIcons.chat,
        // The `@` menus' rule: a failed source is not attached. Its row
        // already names the failure, and this menu offers to parse it again.
        disabled: !materialAttachable(material.extraction.status),
        onSelect: () => onChatWithMaterial(stagedMaterialOfView(material)),
      },
      {
        id: 'rename',
        label: t('workspace.knowledgeBase.actions.rename'),
        icon: menuIcons.rename,
        afterClose: true,
        onSelect: () => startRenaming('material', material.materialId, material.name),
      },
      {
        id: 'delete',
        label: t('workspace.knowledgeBase.actions.delete'),
        icon: menuIcons.delete,
        destructive: true,
        onSelect: openFrom(() => setDeleting({ kind: 'material', material })),
      },
    ];
    // Parsing again cannot fix these until something else changes (a parser
    // is configured; the PDF is split), so it is not the first action.
    if (
      (material.extraction.reasonCode === 'service_unavailable' ||
        material.extraction.reasonCode === 'too_many_pages') &&
      items[0]?.id === 'parse'
    ) {
      const parse = items.shift()!;
      items.splice(items.length - 1, 0, parse);
    }
    return (
      <LibraryItemMenu
        testId={`kb-material-menu-${material.materialId}`}
        label={t('workspace.knowledgeBase.actions.more', { name: material.name })}
        items={items}
      />
    );
  };
  const folderMenu = (folder: LibraryFolder) => (
    <LibraryItemMenu
      testId={`kb-folder-menu-${folder.id}`}
      label={t('workspace.knowledgeBase.actions.more', { name: folder.name })}
      items={[
        {
          id: 'rename',
          label: t('workspace.knowledgeBase.actions.rename'),
          icon: menuIcons.rename,
          afterClose: true,
          onSelect: () => startRenaming('folder', folder.id, folder.name),
        },
        {
          id: 'delete',
          label: t('workspace.knowledgeBase.actions.delete'),
          icon: menuIcons.delete,
          destructive: true,
          onSelect: openFrom(() => setDeleting({ kind: 'folder', folder })),
        },
      ]}
    />
  );

  // ── Rows ────────────────────────────────────────────────────────────
  /** A file's folder, when it is in one: a top-level file shows nothing (#1835 review §3). */
  const folderName = (material: LibraryMaterial) =>
    tree.folders.find((folder) => folder.id === material.folderId)?.name ?? null;

  const fileRow = (material: LibraryMaterial, options: { nested?: boolean; search?: boolean }) => {
    const layout = options.search ? LAYOUT.search : LAYOUT.tree;
    const size = formatMaterialBytes(material.bytes, locale);
    const date = formatLibraryDate(material.createdAt, locale);
    const edit =
      renaming?.kind === 'material' && renaming.targetId === material.materialId ? renaming : null;
    return (
      <li
        key={material.materialId}
        data-testid={`kb-material-${material.materialId}`}
        data-kb-row=""
        data-located={material.materialId === locatedId ? 'true' : undefined}
        {...(!edit ? drag.rowProps('material', material.materialId) : {})}
        className={cn(
          layout.row,
          layout.columns,
          // Carried as the rail carries a course (#1880): lifted, on the rail's
          // pressed-row tint.
          drag.dragId === material.materialId && 'ws-row-dragging bg-[color:var(--ws-tint)]',
        )}
      >
        <div className={cn('flex min-w-0 flex-1 items-start gap-2.5', options.nested && 'pl-6')}>
          <RowChevron />
          <MaterialIcon mime={material.mime} name={material.name} />
          <div className="min-w-0 flex-1">
            {edit ? (
              renameField(edit, t('workspace.knowledgeBase.actions.rename'), nameStemEnd(edit.name))
            ) : (
              // Double-click the name to rename it; touch screens use the ⋯.
              <span
                className="block break-words text-[13px] leading-5 text-[color:var(--ws-ink)]"
                title={material.name}
                onDoubleClick={() => startRenaming('material', material.materialId, material.name)}
              >
                {material.name}
              </span>
            )}
            {material.extraction.parsedLocally ? (
              <span
                data-testid={`kb-parsed-locally-${material.materialId}`}
                className="mt-0.5 block text-[11px] leading-4 text-amber-700 dark:text-amber-400"
              >
                {t('workspace.knowledgeBase.parsedLocally')}
              </span>
            ) : null}
            <span
              className={cn(
                'mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] tabular-nums text-[color:var(--ws-ink-mute)]',
                layout.narrowOnly,
              )}
            >
              <StatusLabel material={material} t={t} compact />
              <span>{size}</span>
              {date ? <span>{date}</span> : null}
              {options.search && folderName(material) ? <span>{folderName(material)}</span> : null}
            </span>
          </div>
        </div>
        {options.search ? <span className={layout.cell}>{folderName(material)}</span> : null}
        <span className={cn(layout.wideOnly, 'whitespace-nowrap')}>
          <StatusLabel material={material} t={t} testId={`kb-status-${material.materialId}`} />
        </span>
        <span className={layout.cell}>{size}</span>
        <span className={layout.cell}>{date}</span>
        <span className={layout.menu}>{materialMenu(material)}</span>
      </li>
    );
  };

  const loadMoreRow = (
    node: LibraryNodeView,
    key: LibraryNodeKey,
    testId: string,
    nested = false,
  ) =>
    node.hasMore ? (
      <li className={cn('py-2.5 pl-[4.25rem] pr-4', nested && 'pl-[5.75rem]')}>
        <button
          type="button"
          data-testid={testId}
          // One read of the list at a time: not while a refresh rereads it.
          disabled={node.loadingMore || tree.refreshing}
          onClick={() => tree.loadMore(key)}
          className="ws-quiet text-[13px] underline disabled:opacity-60"
        >
          {node.loadingMore
            ? t('workspace.knowledgeBase.loading')
            : t('workspace.knowledgeBase.loadMore')}
        </button>
      </li>
    ) : null;

  const folderRow = (folder: LibraryFolder) => {
    const node = tree.folder(folder.id);
    const open = node !== null;
    const edit = renaming?.kind === 'folder' && renaming.targetId === folder.id ? renaming : null;
    const items = t('workspace.knowledgeBase.folder.items', { count: folder.materialCount });
    const date = formatLibraryDate(folder.updatedAt, locale);
    // Below the grid the count and the date go under the name, as a file's size does.
    const narrowMeta = (
      <span
        className={cn(
          'mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] font-normal tabular-nums text-[color:var(--ws-ink-mute)]',
          LAYOUT.tree.narrowOnly,
        )}
      >
        <span>{items}</span>
        {date ? <span>{date}</span> : null}
      </span>
    );
    return (
      <li key={folder.id} data-testid={`kb-folder-${folder.id}`}>
        <div
          data-kb-row=""
          {...drag.folderProps(folder.id)}
          className={cn(
            LAYOUT.tree.row,
            LAYOUT.tree.columns,
            drag.folderTarget === folder.id && 'ws-drop-into',
          )}
        >
          {/* The toggle and the ⋯ are siblings: choosing from the menu never
              expands or collapses the folder. While the name is edited, the
              row holds the field instead of the toggle. */}
          {edit ? (
            <div
              className={cn(
                'flex min-w-0 flex-1 items-start gap-2.5 text-[13px] font-medium',
                LAYOUT.tree.nameSpan,
              )}
            >
              <RowChevron open={open} />
              <FolderIcon open={open} />
              {renameField(edit, t('workspace.knowledgeBase.actions.rename'))}
            </div>
          ) : (
            <button
              type="button"
              data-testid={`kb-folder-toggle-${folder.id}`}
              aria-expanded={open}
              // The second click of a double-click renames instead (below).
              onClick={(event) => {
                if (event.detail > 1) return;
                if (open) tree.collapse(folder.id);
                else tree.expand(folder.id);
              }}
              className={cn(
                'flex min-w-0 flex-1 items-start gap-2.5 rounded-md text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ws-accent)]',
                LAYOUT.tree.nameSpan,
              )}
            >
              <RowChevron open={open} />
              <FolderIcon open={open} />
              <span className="min-w-0 flex-1">
                <span
                  className="block break-words font-semibold leading-5 text-[color:var(--ws-ink)]"
                  onDoubleClick={() => startRenaming('folder', folder.id, folder.name)}
                >
                  {folder.name}
                </span>
                {narrowMeta}
              </span>
            </button>
          )}
          <span data-testid={`kb-folder-items-${folder.id}`} className={LAYOUT.tree.cell}>
            {items}
          </span>
          <span className={LAYOUT.tree.cell}>{date}</span>
          <span className={LAYOUT.tree.menu}>{folderMenu(folder)}</span>
        </div>
        {node ? (
          // The folder's files, one step in, on a faintly sunken ground.
          <ul
            data-testid={`kb-folder-files-${folder.id}`}
            className={cn(
              LIST_RULES,
              'border-t border-[color:var(--ws-line-soft)] [background:color-mix(in_srgb,var(--ws-tint)_40%,transparent)]',
            )}
          >
            {node.status === 'loading' ? (
              <li className="py-2.5 pl-[5.75rem] text-[12px] text-[color:var(--ws-ink-mute)]">
                {t('workspace.knowledgeBase.loading')}
              </li>
            ) : node.status === 'error' ? (
              <li className="flex items-center gap-2 py-2.5 pl-[5.75rem] text-[12px]" role="alert">
                <span>{t(materialLibraryErrorKey(node.error))}</span>
                <button type="button" onClick={() => tree.reload()} className="ws-quiet underline">
                  {t('workspace.knowledgeBase.retry')}
                </button>
              </li>
            ) : node.files.length === 0 ? (
              <li
                data-testid={`kb-folder-empty-${folder.id}`}
                className="py-2.5 pl-[5.75rem] text-[12px] text-[color:var(--ws-ink-mute)]"
              >
                {t('workspace.knowledgeBase.empty.folder')}
              </li>
            ) : (
              node.files.map((material) => fileRow(material, { nested: true }))
            )}
            {loadMoreRow(node, { folderId: folder.id }, `kb-load-more-${folder.id}`, true)}
          </ul>
        ) : null}
      </li>
    );
  };

  const listedIds = new Set(
    [
      ...tree.root.files,
      ...tree.results.files,
      ...tree.folders.flatMap((folder) => tree.folder(folder.id)?.files ?? []),
    ].map((file) => file.materialId),
  );
  useEffect(() => {
    for (const entry of uploads.entries) {
      if (entry.material && listedIds.has(entry.material.materialId)) uploads.dismiss(entry.id);
    }
  });
  const uploadRows = uploads.entries
    .filter((entry) => !entry.material || !listedIds.has(entry.material.materialId))
    .map((entry) => {
      if (entry.material) {
        const material = entry.material;
        if (
          query &&
          !`${material.name} ${material.mimeType ?? ''}`.toLowerCase().includes(query.toLowerCase())
        )
          return null;
        return fileRow(
          {
            materialId: material.materialId,
            name: material.name,
            bytes: material.bytes,
            mime: material.mimeType,
            folderId: null,
            opensInline: false,
            extraction: { status: material.extractionStatus ?? 'pending' },
          },
          { search: tree.mode === 'search' },
        );
      }
      return (
        <li
          key={entry.id}
          data-testid={`kb-${entry.id}`}
          className="flex min-w-0 items-start gap-2.5 px-4 py-2.5 text-[13px] leading-5"
        >
          <RowChevron />
          {entry.error === undefined ? (
            <LoaderCircle {...ROW_ICON} className={cn(ROW_ICON.className, 'animate-spin')} />
          ) : (
            <X {...ROW_ICON} className="mt-0.5 size-4 shrink-0 text-[color:var(--ws-fail)]" />
          )}
          <span className="min-w-0 flex-1 break-words">
            {entry.name}
            {' · '}
            {entry.error === undefined ? (
              <span className="text-[color:var(--ws-ink-mute)]">
                {t('workspace.knowledgeBase.status.uploading')}
              </span>
            ) : (
              <span className="text-[color:var(--ws-fail)]">{entry.error}</span>
            )}
          </span>
          {entry.error !== undefined ? (
            <button
              type="button"
              data-testid={`kb-${entry.id}-dismiss`}
              onClick={() => uploads.dismiss(entry.id)}
              className="ws-quiet shrink-0 text-[12px] underline"
            >
              {t('workspace.knowledgeBase.upload.dismiss')}
            </button>
          ) : null}
        </li>
      );
    });

  // The same row as a folder's, its name a field (#1835 review §1).
  const creatingRow = creating ? (
    <li data-testid="kb-new-folder-row">
      <div data-kb-row="" className={cn(LAYOUT.tree.row, LAYOUT.tree.columns)}>
        <div
          className={cn(
            'flex min-w-0 flex-1 items-start gap-2.5 text-[13px] font-medium',
            LAYOUT.tree.nameSpan,
          )}
        >
          <RowChevron open={false} />
          <FolderIcon />
          <InlineName
            key={creating.id}
            testId="kb-new-folder-input"
            errorTestId="kb-new-folder-error"
            label={t('workspace.knowledgeBase.folder.new')}
            initialName={creating.name}
            busy={creating.busy}
            error={creating.error ? t(creating.error) : null}
            onEdit={(name) =>
              setCreating((current) => (current ? { ...current, name, error: null } : current))
            }
            onCommit={(name, cause) => void commitCreating(name, cause)}
            onCancel={() => cancelCreating(true)}
          />
        </div>
        {/* Size and date: nothing yet. */}
        <span className={LAYOUT.tree.cell} />
        <span className={LAYOUT.tree.cell} />
        {/* Where a folder has its ⋯: the same room, so the row is as tall. */}
        <span className={LAYOUT.tree.menu}>
          <span className="ws-util-btn invisible shrink-0" aria-hidden="true" />
        </span>
      </div>
    </li>
  ) : null;

  /** The file being carried is in a folder: only then can it move out of one. */
  const carriedFromFolder =
    drag.dragKind === 'material' &&
    tree.expanded.some((id) =>
      (tree.folder(id)?.files ?? []).some((file) => file.materialId === drag.dragId),
    );

  // ── What the list region holds ──────────────────────────────────────
  const searching = tree.mode === 'search';
  const primary = searching ? tree.results : tree.root;
  const nothingAtAll =
    !searching &&
    tree.root.status === 'ready' &&
    tree.folders.length === 0 &&
    tree.root.files.length === 0 &&
    uploads.entries.length === 0 &&
    !creating;

  let body: ReactNode;
  if (primary.status === 'loading' && primary.files.length === 0) {
    body = (
      <p
        data-testid="kb-loading"
        className="px-4 py-6 text-center text-[13px] text-[color:var(--ws-ink-mute)]"
      >
        {t('workspace.knowledgeBase.loading')}
      </p>
    );
  } else if (primary.status === 'error') {
    body = (
      <div
        data-testid="kb-error"
        role="alert"
        className="flex flex-col items-start gap-2 px-4 py-4"
      >
        <p className="text-[13px]">{t(materialLibraryErrorKey(primary.error))}</p>
        <button
          type="button"
          data-testid="kb-retry"
          onClick={() => tree.reload()}
          className="ws-quiet text-[13px] underline"
        >
          {t('workspace.knowledgeBase.retry')}
        </button>
      </div>
    );
  } else if (nothingAtAll) {
    body = (
      <div
        data-testid="kb-onboarding"
        className="mx-auto flex max-w-[440px] flex-col items-center px-6 py-14 text-center"
      >
        <span className="mb-4 flex size-12 items-center justify-center rounded-2xl bg-[color:var(--ws-accent-wash)] text-[color:var(--ws-accent)] ring-1 ring-[color:var(--ws-accent-thread)] ring-inset">
          <Library className="size-6" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <h2 className="text-[16px] font-semibold">{t('workspace.knowledgeBase.empty.title')}</h2>
        <p className="mt-1.5 text-[13px] leading-6 text-[color:var(--ws-ink-soft)]">
          {t('workspace.knowledgeBase.empty.body')}
        </p>
        <button
          type="button"
          data-testid="kb-onboarding-upload"
          onClick={() => fileInput.current?.click()}
          className="ws-new mt-5 flex h-9 items-center gap-2 rounded-lg px-3.5 text-[13px] font-medium"
        >
          <Upload className="size-4 shrink-0 opacity-70" aria-hidden="true" />
          {t('workspace.knowledgeBase.upload.button')}
        </button>
      </div>
    );
  } else if (searching) {
    body = (
      <>
        <ListHeader search t={t} />
        <ul data-testid="kb-results" className={LIST_RULES}>
          {uploadRows}
          {tree.results.files.length === 0 ? (
            <li
              data-testid="kb-empty"
              className="px-4 py-6 text-center text-[13px] text-[color:var(--ws-ink-mute)]"
            >
              {t('workspace.knowledgeBase.empty.query', { query })}
            </li>
          ) : (
            tree.results.files.map((material) => fileRow(material, { search: true }))
          )}
          {loadMoreRow(tree.results, 'results', 'kb-load-more')}
        </ul>
      </>
    );
  } else {
    body = (
      <>
        <ListHeader t={t} />
        <ul data-testid="kb-tree" className={LIST_RULES}>
          {creatingRow}
          {tree.folders.map(folderRow)}
          {uploadRows}
          {tree.root.files.map((material) => fileRow(material, {}))}
          {loadMoreRow(tree.root, 'root', 'kb-load-more')}
        </ul>
      </>
    );
  }

  const perFileLimits = tree.limits
    ? t('workspace.knowledgeBase.limits.perFile', {
        document: formatMaterialBytes(tree.limits.documentMaxBytes, locale),
        media: formatMaterialBytes(tree.limits.mediaMaxBytes, locale),
      })
    : null;
  const uploadButton = (
    <button
      type="button"
      data-testid="kb-upload"
      onClick={() => fileInput.current?.click()}
      aria-describedby={perFileLimits ? limitsId : undefined}
      // The primary action: filled, as the composer's send is.
      className="flex h-9 items-center gap-2 rounded-lg bg-primary px-3 text-[13px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ws-accent)] focus-visible:ring-offset-2"
    >
      <Upload className="size-4 shrink-0" aria-hidden="true" />
      {t('workspace.knowledgeBase.upload.button')}
    </button>
  );

  return (
    <main
      ref={scroller}
      data-testid="pro-workspace-library"
      aria-labelledby="pro-workspace-library-title"
      // Room for the sticky column names, so a row given the focus is not under them.
      className="ws-canvas relative flex min-w-0 flex-1 flex-col overflow-y-auto [overflow-anchor:none] [scroll-padding-top:2.75rem]"
    >
      {/* Below `md` the rail is gone, so the page carries its own way out. */}
      <div className="flex h-12 shrink-0 items-center px-4 md:hidden">
        <button
          type="button"
          data-testid="kb-back"
          onClick={onLeave}
          className="ws-quiet inline-flex h-8 items-center gap-1.5 text-[13px]"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          {t('workspace.knowledgeBase.back')}
        </button>
      </div>

      {/* Three regions told apart by space, not rules (#1835 review §2). */}
      <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 px-4 pb-12 pt-2 sm:px-8 md:pt-8">
        <header data-testid="kb-header" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1
              ref={heading}
              id="pro-workspace-library-title"
              tabIndex={-1}
              className="mr-auto text-[22px] font-semibold tracking-tight outline-none"
            >
              {t('workspace.knowledgeBase.title')}
            </h1>
            {/* Outlined, as the buttons beside it are. */}
            <label className="flex h-9 w-full items-center gap-2 rounded-lg border border-[color:var(--ws-line)] bg-[color:var(--ws-surface)] px-3 text-[color:var(--ws-ink-mute)] transition-[border-color,box-shadow] focus-within:border-[color:var(--ws-accent-thread)] focus-within:shadow-[0_0_0_3px_var(--ws-accent-wash)] sm:w-64">
              <Search className="size-4 shrink-0" aria-hidden="true" />
              <input
                data-testid="kb-search"
                type="search"
                value={queryInput}
                onChange={(event) => changeQuery(event.target.value)}
                placeholder={t('workspace.knowledgeBase.search')}
                aria-label={t('workspace.knowledgeBase.search')}
                className="min-w-0 flex-1 bg-transparent text-[13px] text-[color:var(--ws-ink)] outline-none placeholder:text-[color:var(--ws-ink-mute)]"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                ref={newFolderButton}
                type="button"
                data-testid="kb-folder-new"
                disabled={creating?.busy}
                onClick={startCreating}
                className="ws-new flex h-9 items-center gap-2 rounded-lg px-3 text-[13px] disabled:opacity-60"
              >
                <FolderPlus className="size-4 shrink-0 opacity-60" aria-hidden="true" />
                {t('workspace.knowledgeBase.folder.new')}
              </button>
              {perFileLimits ? (
                <Tooltip>
                  <TooltipTrigger asChild>{uploadButton}</TooltipTrigger>
                  <TooltipContent className="hidden md:block">{perFileLimits}</TooltipContent>
                </Tooltip>
              ) : (
                uploadButton
              )}
              <input
                ref={fileInput}
                data-testid="kb-upload-input"
                type="file"
                multiple
                accept={WORKBENCH_MATERIAL_ACCEPT}
                className="hidden"
                onChange={(event) => {
                  uploads.start(Array.from(event.target.files ?? []));
                  // The same file can be chosen again after a failure.
                  event.target.value = '';
                }}
              />
            </div>
          </div>
          {/* Touch screens have no hover: below `md` the per-file limits are
              written out; above it they are the upload button's tooltip.
              Either way the button is described by them. */}
          {perFileLimits ? (
            <p
              id={limitsId}
              data-testid="kb-upload-limits"
              className="text-[12px] text-[color:var(--ws-ink-mute)] md:hidden"
            >
              {perFileLimits}
            </p>
          ) : null}
        </header>

        {tree.limits ? (
          // One panel, two measures side by side: the knowledge base's own
          // allowance, and the file storage counted apart from it.
          <section
            className={cn(
              'grid overflow-hidden rounded-xl border border-[color:var(--ws-line)] bg-[color:var(--ws-surface)] shadow-[var(--ws-lift-sm)]',
              Number.isFinite(tree.limits.assetUsedBytes) && 'sm:grid-cols-2',
            )}
          >
            <Usage limits={tree.limits} locale={locale} t={t} />
            <FileStorage
              limits={tree.limits}
              locale={locale}
              t={t}
              onDeleteCourse={onDeleteCourse}
              onChanged={() => tree.reload()}
            />
          </section>
        ) : null}

        <section aria-live="polite">
          {tree.error && primary.status === 'ready' ? (
            <div
              data-testid="kb-stale"
              role="alert"
              className="mb-3 flex flex-wrap items-center gap-2 text-[12px] text-[color:var(--ws-ink-soft)]"
            >
              <span>
                {t(materialLibraryErrorKey(tree.error))}
                {' · '}
                {t('workspace.knowledgeBase.error.stale')}
              </span>
              <button type="button" onClick={() => tree.reload()} className="ws-quiet underline">
                {t('workspace.knowledgeBase.retry')}
              </button>
            </div>
          ) : null}
          <div
            ref={list}
            data-testid="kb-list"
            // `clip`, not `hidden`: the rounded corners still clip, but the
            // list is no scroll container, so its column names can stick.
            className="@container overflow-clip rounded-xl border border-[color:var(--ws-line)] bg-[color:var(--ws-surface)] shadow-[var(--ws-lift-sm)]"
          >
            {body}
            {!searching && primary.status === 'ready' ? (
              // The rail's ground (#1880): stated as soon as a file in a folder
              // is carried -- a top-level file has nowhere to move out of -- and
              // pinned to the foot of the page so it is in reach of a long list.
              <div
                {...drag.folderProps()}
                data-testid="kb-drop-top-level"
                data-armed={carriedFromFolder ? 'true' : 'false'}
                className={cn(
                  // Folded away at rest (no blank foot under the last row),
                  // opened while a file in a folder is carried.
                  'ws-ground-drop ws-kb-ground-drop',
                  carriedFromFolder && 'ws-ground-drop-armed',
                  drag.folderTarget === '' && 'ws-drop-into',
                )}
              >
                {carriedFromFolder ? (
                  <span className="ws-ground-drop-label">{t('workspace.dropToUnfile')}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      </div>

      {deleting?.kind === 'material' ? (
        <DeleteDialog
          key={`material-${deleting.material.materialId}`}
          testId="kb-delete-dialog"
          title={t('workspace.knowledgeBase.delete.materialTitle', {
            name: deleting.material.name,
          })}
          lines={[
            t('workspace.knowledgeBase.delete.materialLinks'),
            t('workspace.knowledgeBase.delete.materialCourses'),
            t('workspace.knowledgeBase.delete.cannotUndo'),
          ]}
          remove={() => deleteLibraryMaterial(deleting.material.materialId)}
          onSettled={() => reloadIfMounted.current()}
          onDeleted={() => {
            opener.current = null;
          }}
          onClose={() => setDeleting(null)}
          returnFocus={returnFocus}
          t={t}
        />
      ) : deleting?.kind === 'folder' ? (
        <DeleteDialog
          key={`folder-${deleting.folder.id}`}
          testId="kb-delete-dialog"
          title={t('workspace.knowledgeBase.delete.folderTitle', { name: deleting.folder.name })}
          lines={[
            t('workspace.knowledgeBase.delete.folderContents', {
              count:
                tree.folders.find((folder) => folder.id === deleting.folder.id)?.materialCount ??
                deleting.folder.materialCount,
            }),
          ]}
          remove={() => deleteLibraryFolder(deleting.folder.id)}
          onSettled={() => reloadIfMounted.current()}
          onDeleted={() => {
            opener.current = null;
          }}
          onClose={() => setDeleting(null)}
          returnFocus={returnFocus}
          t={t}
        />
      ) : null}
    </main>
  );
}

/** The column names, on a wide list (on a narrow one each row says what it is). */
function ListHeader({ search = false, t }: { readonly search?: boolean; readonly t: Translate }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        search ? LAYOUT.search.header : LAYOUT.tree.header,
        search ? LAYOUT.search.columns : LAYOUT.tree.columns,
      )}
    >
      <span>{t('workspace.knowledgeBase.column.name')}</span>
      {search ? <span>{t('workspace.knowledgeBase.column.folder')}</span> : null}
      <span>{t('workspace.knowledgeBase.column.status')}</span>
      <span>{t('workspace.knowledgeBase.column.size')}</span>
      <span>{t('workspace.knowledgeBase.column.date')}</span>
      <span />
    </div>
  );
}
