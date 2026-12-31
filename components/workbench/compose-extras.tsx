'use client';

/**
 * Shared composer extras for the Pro workbench surfaces: material attachment
 * (durable upload into the library) and the `/` skill menu. Used by
 * the homepage/workspace launch face and the ongoing conversation composer.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { AtSign, Loader2, Paperclip, Sparkles } from 'lucide-react';
import { SpeechButton } from '@/components/audio/speech-button';
import { useASRAvailable } from '@/lib/hooks/use-asr-available';
import { useI18n } from '@/lib/hooks/use-i18n';
import { errorText } from '@/lib/i18n/error-text';
import { cn } from '@/lib/utils/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  uploadWorkbenchMaterial,
  WorkbenchMaterialUploadError,
  type WorkbenchMaterial,
  type ChatNode,
} from '@/lib/workbench/session-store';
import {
  skillDescription,
  skillTitle,
  useAgentSkills,
  type AgentSkillInfo,
} from '@/lib/workbench/agent-skills';
import {
  createMaterialUploadIdentityGate,
  MAX_COMPOSER_MATERIALS,
  scheduleMaterialUploadBatch,
} from '@/lib/workbench/material-upload-scheduling';
import {
  resolveWorkbenchMaterialMime,
  WORKBENCH_MATERIAL_ACCEPT,
} from '@/lib/workbench/material-upload-policy';
import { UploadRefusedError } from '@/lib/workbench/upload-refused';
import {
  attachmentRoom,
  attachmentSendBlock,
  isPreviewableImage,
  isRetryableUploadFailure,
  retryingEntry,
  withUploadFailed,
  withUploadProgress,
  withUploadStaged,
  type AttachmentSendBlock,
  type ComposerAttachment,
  type StagedAttachment,
  type UploadingAttachment,
} from '@/lib/workbench/composer-attachments';
import { slashQuery } from '@/lib/workbench/composer-skills';
import {
  extractionOf,
  parseLibraryMaterial,
  type MaterialExtractionState,
  searchMaterialLibrary,
} from '@/lib/workbench/material-library-client';
import { useFollowedMaterials } from '@/lib/workbench/use-followed-materials';
import { watchOwnerNotifications } from '@/lib/owner-notifications-client';
import {
  materialMentionCandidates,
  type MaterialMentionCandidate,
} from '@/lib/workbench/material-mention';
import { useIsHidden } from '@/lib/workbench/shell-extensions';

// ── Skills (the `/` and composer `+` menus) ──────────────────────────────────
//
// The registry itself (the fetch, its cache, `useAgentSkills`) lives in
// `lib/workbench/agent-skills` so the chat timeline can name a loaded skill
// without importing the composer's upload machinery. The `/` grammar
// (`slashQuery`, and writing a handle into the draft) lives in
// `lib/workbench/composer-skills`. Both re-exported here because every composer
// surface already imports skills from this module.

export { useAgentSkills, slashQuery, type AgentSkillInfo };

export function SkillSlashMenu({
  filter,
  onPick,
  onDismiss,
  title,
}: {
  filter: string;
  onPick: (skill: AgentSkillInfo) => void;
  /**
   * The menu's one exit — the SAME contract the `@` course menu has with
   * `closeMention`: Escape (from the textarea OR from inside the menu) and a
   * press outside both go through here, and the SURFACE records the dismissal
   * against its draft, which is what unmounts this menu. No local hidden
   * state: a menu that closes itself while its trigger text is still live
   * leaves the surface believing it is open, and the skill button's next
   * click dying on a zombie.
   */
  onDismiss: () => void;
  title: string;
}) {
  const { t } = useI18n();
  const { skills, loading, error, reload } = useAgentSkills();
  const titleId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const matches = [...skills]
    .sort((a, b) => Number(b.source === 'user') - Number(a.source === 'user'))
    .filter(
      (s) =>
        !filter ||
        s.name.toLowerCase().includes(filter.toLowerCase()) ||
        // The row leads with the display name, so typing THAT has to find the row
        // — in whichever language it is currently reading in.
        (skillTitle(s, t) ?? '').toLowerCase().includes(filter.toLowerCase()) ||
        (s.title ?? '').toLowerCase().includes(filter.toLowerCase()),
    );

  useEffect(() => {
    const option = optionRefs.current[highlightedIndex];
    option?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  useEffect(() => {
    // A press outside the menu puts it away — same rule, same exceptions as
    // `CourseMentionMenu`: the textarea is exempt (moving the caret while
    // typing a query is not "somewhere else"), and elements marked
    // `data-mention-keep-open` exempt themselves.
    const onPointerDown = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (menuRef.current?.contains(target)) return;
      if (target.closest('[data-mention-keep-open]')) return;
      onDismiss();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onDismiss]);

  useEffect(() => {
    // Escape is armed even with NOTHING to pick: the menu can open onto a
    // failed or empty list (the skill button seeds `/` without asking the
    // registry first), and a menu that cannot be closed is worse than one that
    // closes without choosing. It also closes from INSIDE the menu — the
    // error branch's retry button can hold focus, and the keyboard must still
    // work afterwards. Navigation and picking stay matches-gated.
    const onKeyDown = (event: KeyboardEvent) => {
      const textarea = menuRef.current?.parentElement?.querySelector(
        'textarea, [data-composer-input]',
      );
      const onTextarea = event.target === textarea;
      if (event.isComposing) return;

      if (event.key === 'Escape') {
        const inMenu =
          event.target instanceof Node && menuRef.current?.contains(event.target) === true;
        if (!onTextarea && !inMenu) return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        return;
      }

      if (!onTextarea || matches.length === 0) return;

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        setHighlightedIndex((current) => (current + direction + matches.length) % matches.length);
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        onPick(matches[highlightedIndex] ?? matches[0]);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [highlightedIndex, matches, onDismiss, onPick]);

  const groups = [
    { source: 'user' as const, label: t('workspace.composer.userSkillsGroup') },
    { source: 'builtin' as const, label: t('workspace.composer.builtinSkillsGroup') },
  ];
  return (
    <div
      ref={menuRef}
      data-testid="workbench-skill-menu"
      data-esc-owner=""
      role="listbox"
      aria-labelledby={titleId}
      className="pro-skill-slash-popover absolute bottom-full left-0 z-30 mb-1.5 w-full max-w-[340px] overflow-hidden rounded-xl border border-border bg-popover shadow-lg"
    >
      <p id={titleId} className="px-3 pb-1 pt-2 text-[10.5px] font-medium text-muted-foreground">
        {title}
      </p>
      <ul className="max-h-56 overflow-y-auto pb-1">
        {loading ? (
          <li className="flex items-center gap-2 px-3 py-3 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
            {t('workspace.composer.skillsLoading')}
          </li>
        ) : error ? (
          <li className="px-3 py-3 text-[11px] text-muted-foreground">
            <span>{t('workspace.composer.skillsLoadFailed')}</span>{' '}
            <button
              type="button"
              className="text-[var(--wb-accent)] hover:underline"
              onClick={() => void reload().catch(() => {})}
            >
              {t('workspace.composer.retrySkills')}
            </button>
          </li>
        ) : matches.length === 0 ? (
          <li className="px-3 py-3 text-[11px] text-muted-foreground">
            {filter
              ? t('workspace.composer.noSkillMatch', { query: `/${filter}` })
              : t('workspace.composer.noSkillsAvailable')}
          </li>
        ) : (
          groups.map((group) => {
            const items = matches.filter((skill) => skill.source === group.source);
            if (items.length === 0) return null;
            return (
              <li key={group.source}>
                <p className="px-3 pb-1 pt-2 text-[10px] font-medium text-muted-foreground">
                  {group.label}
                </p>
                <ul>
                  {items.map((skill) => {
                    const index = matches.indexOf(skill);
                    return (
                      <li key={skill.id}>
                        <button
                          ref={(node) => {
                            optionRefs.current[index] = node;
                          }}
                          type="button"
                          role="option"
                          aria-selected={index === highlightedIndex}
                          data-highlighted={index === highlightedIndex ? 'true' : undefined}
                          data-testid={`workbench-skill-option-${skill.id}`}
                          onPointerDown={(event) => {
                            // Keep the editor selection and soft keyboard until the tap commits.
                            if (event.button === 0) event.preventDefault();
                          }}
                          onClick={() => onPick(skill)}
                          onPointerEnter={(event) => {
                            if (event.pointerType === 'mouse') setHighlightedIndex(index);
                          }}
                          className={cn(
                            'flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors hover:bg-muted',
                            index === highlightedIndex && 'bg-muted',
                          )}
                        >
                          <span className="flex min-w-0 max-w-full items-baseline gap-1.5">
                            {/* Display name + English id: the name is what the reader
                    recognises, the id is what they type and what the session
                    records. The id is never dropped — it is the skill's actual
                    handle. */}
                            {skillTitle(skill, t) ? (
                              <span className="min-w-0 truncate text-[12.5px] font-medium text-foreground">
                                {skillTitle(skill, t)}
                              </span>
                            ) : null}
                            <span
                              className={cn(
                                'shrink-0 text-[11px] text-muted-foreground',
                                !skillTitle(skill, t) &&
                                  'text-[12.5px] font-medium text-foreground',
                              )}
                            >
                              /{skill.name}
                            </span>
                          </span>
                          <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                            {skillDescription(skill, t)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}

// ── Materials ────────────────────────────────────────────────────────────────

/**
 * Where a staged material's extraction stands, as the composer last read it:
 * from the upload's answer, then from polling while it is parsed.
 */
export type ComposerMaterialExtraction = MaterialExtractionState;

/** What `addExisting` did: staged it, found it staged, or could not (cap, gate). */
export type AddExistingOutcome = 'staged' | 'already' | 'full' | 'disabled';

/**
 * Something the attachment area says that belongs to no card: a batch that
 * did not fit under the per-message cap (refused whole, as before), with how
 * many it held and how many more fit.
 */
export interface ComposerAttachmentNotice {
  readonly kind: 'cap';
  readonly attempted: number;
  readonly room: number;
}

export interface ComposerMaterials {
  /** Runtime rollout gate shared by picker, paste, and drop entry points. */
  enabled: boolean;
  /** The gate has answered, either way (`enabled` alone cannot tell "not yet" from "no"). */
  enabledKnown: boolean;
  /**
   * Every attachment in the order it was added, each in its current state.
   * An entry keeps its place as its upload settles; the cap counts them all.
   */
  attachments: readonly ComposerAttachment[];
  /** The staged materials, in the order they were added (what a send carries). */
  materials: WorkbenchMaterial[];
  /**
   * The staged materials' extraction by id, once this composer has read it
   * again; a material missing here is as its `extractionStatus` says.
   */
  extraction: Readonly<Record<string, ComposerMaterialExtraction>>;
  /** What the attachment area says beside the cards (a refused batch). */
  notice: ComposerAttachmentNotice | null;
  dismissNotice: () => void;
  /** Why a send must wait, or null: a failed upload, else one still on its way. */
  sendBlock: AttachmentSendBlock | null;
  /** Send a failed upload again (only a failure that can be retried). */
  retryFailed: (id: string) => void;
  /** Queue a staged material whose parse failed for another parse. */
  retryExtraction: (materialId: string) => void;
  addFiles: (files: FileList | File[]) => void;
  /**
   * Stage a material the knowledge base already holds (the `@` picker): one
   * more entry, attached only when the message is sent. One already staged is
   * left as it is; the per-message cap applies as it does to uploads.
   * Answers what happened, for a caller that must know (the knowledge base
   * page's hand-over); `full` has already told the user.
   */
  addExisting: (material: WorkbenchMaterial) => AddExistingOutcome;
  /** Remove a staged material by its material id (an `@` mention taken out of the text). */
  remove: (materialId: string) => void;
  /**
   * Remove any attachment by its id, whatever its state. An upload still on
   * its way is cancelled, so nothing of it is left in the library, and its
   * slot is free at once.
   */
  removeAttachment: (id: string) => void;
  /** Remove only the staged objects accepted by this send. Later picks survive. */
  removeSent: (sent: readonly WorkbenchMaterial[]) => void;
  /** Drop what is staged or failed; uploads still on their way stay and land here. */
  clear: () => void;
  /**
   * A new conversation in this composer: nothing staged, uploading or failed
   * is kept, and an upload still in flight is no longer this draft's -- it
   * may finish into the library, but its card stays with the draft it was
   * picked for. `clear` keeps such uploads.
   */
  startOver: () => void;
}

let materialsEnabledCache: boolean | null = null;
let materialsProbe: Promise<boolean> | null = null;

/**
 * The server's answer, remembered for the life of the tab: whether the
 * material upload path can actually serve a request.
 *
 * The branch substitution: the reference's probe reads `materialsEnabled`
 * (its runtime answers `enabled && isAgentMaterialsEnabled()`). This port has
 * no separate materials flag — the materials routes gate on the runtime
 * itself (materials are consumed by agent sessions) — so the probe reads the runtime's `enabled` field,
 * which IS the upload action's precondition (the server serves no materials when
 * it is false).
 */
async function probeMaterialsEnabled(): Promise<boolean> {
  if (materialsEnabledCache !== null) return materialsEnabledCache;
  if (!materialsProbe) {
    materialsProbe = fetch('/api/agent/runtime')
      .then(async (response) => (response.ok ? ((await response.json()) as unknown) : null))
      .then((body) => {
        const enabled =
          !!body && typeof body === 'object' && (body as { enabled?: unknown }).enabled === true;
        materialsEnabledCache = enabled;
        return enabled;
      })
      .catch(() => false)
      .finally(() => {
        materialsProbe = null;
      });
  }
  return materialsProbe;
}

/** The rollout gate as this surface knows it: still asking, or the answer. */
type MaterialUploadsGate = 'pending' | 'on' | 'off';

function useMaterialUploadsGate(): MaterialUploadsGate {
  const [gate, setGate] = useState<MaterialUploadsGate>(() =>
    materialsEnabledCache === null ? 'pending' : materialsEnabledCache ? 'on' : 'off',
  );
  useEffect(() => {
    let cancelled = false;
    void probeMaterialsEnabled().then((value) => {
      if (!cancelled) setGate(value ? 'on' : 'off');
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return gate;
}

/** Runtime-delivered rollout gate; false until the server probe says true. */
export function useMaterialUploadsEnabled(): boolean {
  return useMaterialUploadsGate() === 'on';
}

interface AttachmentBucket {
  current: readonly ComposerAttachment[];
  notice: ComposerAttachmentNotice | null;
  identityGate: ReturnType<typeof createMaterialUploadIdentityGate>;
}

export function useComposerMaterials(
  initialMaterials: readonly WorkbenchMaterial[] = [],
  owner: object | null = null,
): ComposerMaterials {
  const { t, locale } = useI18n();
  const gate = useMaterialUploadsGate();
  const enabled = gate === 'on';
  const seq = useRef(0);
  const nextId = () => `att-${seq.current++}`;
  /** The uploads on their way, by the id of their entry. */
  const uploads = useRef(new Map<string, AbortController>());
  // Every callback closes over its own bucket, including upload progress
  // and send completion. The home composer always uses the default bucket.
  const [buckets] = useState(() => new Map<object | null, AttachmentBucket>());
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const list: AttachmentBucket = buckets.get(owner) ?? {
    notice: null,
    identityGate: createMaterialUploadIdentityGate(),
    current: initialMaterials.slice(0, MAX_COMPOSER_MATERIALS).map(
      (material): StagedAttachment => ({
        id: nextId(),
        status: 'staged',
        name: material.name,
        mime: material.mimeType ?? '',
        size: material.bytes,
        material,
      }),
    ),
  };
  useLayoutEffect(() => {
    if (!buckets.has(owner)) buckets.set(owner, list);
  });
  const attachments = list.current;
  const setNotice = (notice: ComposerAttachmentNotice | null) => {
    list.notice = notice;
    refresh();
  };

  const commit = (next: readonly ComposerAttachment[]) => {
    const previous = list.current;
    if (next === previous) return;
    // A local preview leaves with its entry.
    const kept = new Set(next.map((entry) => entry.previewUrl).filter(Boolean));
    for (const entry of previous) {
      if (entry.previewUrl && !kept.has(entry.previewUrl)) URL.revokeObjectURL(entry.previewUrl);
    }
    list.current = next;
    refresh();
  };
  const update = (
    change: (current: readonly ComposerAttachment[]) => readonly ComposerAttachment[],
  ) => commit(change(list.current));

  // Previews still held when the composer goes away are released with it.
  useEffect(
    () => () => {
      for (const bucket of buckets.values()) {
        for (const entry of bucket.current) {
          if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
        }
      }
    },
    [buckets],
  );

  /** Why an upload failed, and whether sending it again can help. */
  const failureOf = (err: unknown) => {
    if (err instanceof UploadRefusedError) {
      const reason = errorText(t, err.code, 'workbench.material.uploadFailedShort');
      return { reason, brief: reason, retryable: false };
    }
    const status = err instanceof WorkbenchMaterialUploadError ? err.status : undefined;
    const retryable = isRetryableUploadFailure(status);
    // The refusals the user can act on are said as such; anything else (a
    // server or network failure) is just "upload interrupted".
    const refused = err instanceof WorkbenchMaterialUploadError && !retryable;
    const reason = refused ? err.userMessage(t, locale) : t('workbench.material.uploadInterrupted');
    const brief = refused ? err.briefMessage(t, locale) : reason;
    return { reason, brief, retryable };
  };

  /**
   * Start the uploads for entries already on the list. Each settles its own
   * entry by id; one removed meanwhile is not
   * touched, and one removed before its turn is not sent at all.
   */
  const runUploads = (entries: readonly UploadingAttachment[]) => {
    const upload = async (entry: UploadingAttachment): Promise<boolean> => {
      const { id, file } = entry;
      // Removed before its turn: not sent at all.
      if (!list.current.some((item) => item.id === id && item.status === 'uploading')) {
        return false;
      }
      // Whole percents only: a re-render per progress event is wasted.
      let shown = 0;
      const onProgress = (sent: number) => {
        const percent = Math.floor(sent * 100);
        if (percent === shown) return;
        shown = percent;
        update((current) => withUploadProgress(current, id, percent / 100));
      };
      const abort = new AbortController();
      uploads.current.set(id, abort);
      try {
        const staged = await uploadWorkbenchMaterial(file, { onProgress, signal: abort.signal });
        update((current) => withUploadStaged(current, id, staged));
        return true;
      } catch (err) {
        update((current) => withUploadFailed(current, id, failureOf(err)));
        return false;
      } finally {
        uploads.current.delete(id);
      }
    };
    void scheduleMaterialUploadBatch(list.identityGate, [...entries], upload);
  };

  const addFiles = (files: FileList | File[]) => {
    if (!enabled) return;
    const selected = Array.from(files);
    if (selected.length === 0) return;
    const current = list.current;
    const room = attachmentRoom(current);
    if (selected.length > room) {
      // As before, a batch that does not fit is refused whole; the attachment
      // area says how many more fit.
      setNotice({ kind: 'cap', attempted: selected.length, room });
      return;
    }
    setNotice(null);
    const entries = selected.map((file): UploadingAttachment => {
      const mime = resolveWorkbenchMaterialMime({ mimeType: file.type, fileName: file.name });
      return {
        id: nextId(),
        status: 'uploading',
        name: file.name,
        mime,
        size: file.size,
        ...(isPreviewableImage(mime) ? { previewUrl: URL.createObjectURL(file) } : {}),
        file,
        progress: 0,
      };
    });
    commit([...current, ...entries]);
    runUploads(entries);
  };

  const retryFailed = (id: string) => {
    if (!enabled) return;
    const retry = retryingEntry(list.current, id);
    if (!retry) return;
    update((current) => current.map((entry) => (entry.id === id ? retry : entry)));
    runUploads([retry]);
  };

  // ── Extraction ──────────────────────────────────────────────────────
  // A staged upload is parsed by the server in the background: its card
  // follows the parse.
  const [extraction, setExtraction] = useState<Record<string, ComposerMaterialExtraction>>({});
  const materials = useMemo(
    () =>
      attachments
        .filter((entry): entry is StagedAttachment => entry.status === 'staged')
        .map((entry) => entry.material),
    [attachments],
  );
  // Extraction belongs to the library material: every one that is not done is
  // followed, across all drafts, even when its card is off screen. A failed one
  // too: it may be parsed again from here or from the knowledge base.
  const parsingIds: string[] = [];
  for (const bucket of buckets.has(owner) ? buckets.values() : [...buckets.values(), list]) {
    for (const entry of bucket.current) {
      if (entry.status !== 'staged') continue;
      const { materialId, extractionStatus } = entry.material;
      const status = extraction[materialId]?.status ?? extractionStatus;
      if (status === 'pending' || status === 'running' || status === 'failed') {
        parsingIds.push(materialId);
      }
    }
  }
  useFollowedMaterials(parsingIds, (materialId, material) =>
    setExtraction((current) => ({
      ...current,
      [materialId]: material
        ? extractionOf(material)
        : // Gone from the library: there is no file left to parse.
          { status: 'failed', reasonCode: 'source_unavailable' },
    })),
  );

  const retryExtraction = (materialId: string) => {
    setExtraction((current) => ({ ...current, [materialId]: { status: 'pending' } }));
    // A parse that cannot be started again shows as failed on its card, with
    // the same retry; the attachment area says it, not a toast.
    parseLibraryMaterial(materialId).catch(() => {
      setExtraction((current) => ({ ...current, [materialId]: { status: 'failed' } }));
    });
  };

  const addExisting = (material: WorkbenchMaterial): AddExistingOutcome => {
    if (!enabled) return 'disabled';
    const current = list.current;
    if (
      current.some(
        (entry) => entry.status === 'staged' && entry.material.materialId === material.materialId,
      )
    ) {
      return 'already';
    }
    const room = attachmentRoom(current);
    if (room < 1) {
      setNotice({ kind: 'cap', attempted: 1, room });
      return 'full';
    }
    commit([
      ...current,
      {
        id: nextId(),
        status: 'staged',
        name: material.name,
        mime: material.mimeType ?? '',
        size: material.bytes,
        material,
      },
    ]);
    return 'staged';
  };

  const removeAttachment = (id: string) => {
    update((current) => current.filter((entry) => entry.id !== id));
    uploads.current.get(id)?.abort();
    setNotice(null);
  };

  return {
    enabled,
    enabledKnown: gate !== 'pending',
    attachments,
    materials,
    extraction,
    notice: list.notice,
    dismissNotice: () => setNotice(null),
    sendBlock: attachmentSendBlock(attachments, extraction),
    retryFailed,
    retryExtraction,
    addFiles,
    addExisting,
    remove: (materialId) => {
      update((current) =>
        current.filter(
          (entry) => !(entry.status === 'staged' && entry.material.materialId === materialId),
        ),
      );
    },
    removeAttachment,
    removeSent: (sent) => {
      const snapshot = new Set(sent);
      update((current) =>
        current.filter((entry) => !(entry.status === 'staged' && snapshot.has(entry.material))),
      );
    },
    clear: () => {
      // Uploads are not cancelled by clear: they keep their place and land here.
      update((current) => current.filter((entry) => entry.status === 'uploading'));
      setNotice(null);
    },
    startOver: () => {
      // Everything goes; an upload in flight finds no entry to settle.
      commit([]);
      setNotice(null);
    },
  };
}

/** Which composer a knowledge base hand-over is for, decided when it was asked. */
export type MaterialSeedTarget =
  | { readonly kind: 'home' }
  /** A conversation's composer, by its owner key (`draft:<courseId>` for a new one). */
  | { readonly kind: 'chat'; readonly ownerKey: string };

/**
 * "Chat with this material" from the knowledge base page: one material to
 * stage in one composer, once. `key` tells one hand-over from the next.
 */
export interface MaterialSeed {
  readonly key: number;
  readonly material: WorkbenchMaterial;
  readonly target: MaterialSeedTarget;
}

/**
 * Stage a hand-over in this composer if it is the one the hand-over names,
 * and say whether the composer must wait for it.
 *
 * While the materials gate has not answered, the hand-over waits -- and so
 * must this composer's send (the answer is `true`): a message sent then would
 * leave without the material the teacher chose. Once the gate answers yes it
 * is staged -- only staged, nothing is uploaded or attached before the
 * message is sent (RFC #1716 §4); answered no, nothing can be staged here and
 * the hand-over is over. `onConsumed` hands the key back once, when the
 * outcome is known: staged, already staged, refused by the per-message cap
 * (which `addExisting` has already told the user; not kept to reappear
 * later), or materials not offered.
 *
 * Call it AFTER any effect that resets the composer. A reset that runs again
 * for the same hand-over -- React replaying effects in development -- is
 * answered by staging it again (`addExisting` keeps one pill per material);
 * a refused one is not tried twice.
 */
export function useMaterialSeed(input: {
  readonly seed: MaterialSeed | null | undefined;
  /** This composer is the seed's target. */
  readonly targeted: boolean;
  readonly materials: Pick<ComposerMaterials, 'enabled' | 'enabledKnown' | 'addExisting'>;
  readonly onConsumed?: (key: number) => void;
}): boolean {
  const { seed, targeted, materials, onConsumed } = input;
  /** The hand-over this composer answered, and how. */
  const handled = useRef<{ readonly key: number; readonly outcome: AddExistingOutcome } | null>(
    null,
  );
  useEffect(() => {
    if (!seed || !targeted || !materials.enabledKnown) return;
    const earlier = handled.current?.key === seed.key ? handled.current.outcome : null;
    if (earlier === 'full' || earlier === 'disabled') return;
    const outcome = materials.enabled ? materials.addExisting(seed.material) : 'disabled';
    if (earlier !== null) return;
    handled.current = { key: seed.key, outcome };
    onConsumed?.(seed.key);
    // `materials` is a fresh object each render; the gate is what can change
    // the outcome, and `handled` keeps the answer to one per key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed, targeted, materials.enabled, materials.enabledKnown]);
  return Boolean(seed && targeted && !materials.enabledKnown);
}

export function AttachButton({
  onFiles,
  disabled,
  label,
  testId = 'workbench-attach',
}: {
  onFiles: (files: FileList | File[]) => void;
  disabled?: boolean;
  label: string;
  testId?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const materialsEnabled = useMaterialUploadsEnabled();
  if (!materialsEnabled) return null;
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={WORKBENCH_MATERIAL_ACCEPT}
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid={testId}
            disabled={disabled}
            aria-label={label}
            onClick={() => inputRef.current?.click()}
            className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            <Paperclip className="size-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          {label}
        </TooltipContent>
      </Tooltip>
    </>
  );
}

/**
 * The composer's classroom-mention entry, between attach and skill. Clicking
 * opens the SAME course picker the `@` keystroke opens — the surface's
 * `openMention` focuses the textarea first, because the picker's ↑/↓/Enter
 * contract lives there. Purely presentational, like its two neighbours.
 */
export function AtSignButton({
  onClick,
  disabled,
  label,
  testId = 'workbench-mention-button',
}: {
  onClick: () => void;
  disabled?: boolean;
  label: string;
  testId?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          disabled={disabled}
          aria-label={label}
          onClick={onClick}
          className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
        >
          <AtSign className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The composer's skill entry — the ZCode-shaped half of the old `+`: clicking
 * opens the slash menu over the input by seeding a `/` token at the caret (the
 * surface's `openSkillMenu`), and picking writes the `/handle` into the draft
 * as text. Purely presentational; each surface wires its own draft/caret
 * mechanics into `onClick`.
 */
export function SkillButton({
  onClick,
  disabled,
  label,
  testId = 'workbench-skill-button',
}: {
  onClick: () => void;
  disabled?: boolean;
  label: string;
  testId?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          disabled={disabled}
          aria-label={label}
          onPointerDown={(event) => {
            if (event.button === 0) event.preventDefault();
          }}
          onClick={onClick}
          className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
        >
          <Sparkles className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The composer's voice-dictation control: wraps the shared `SpeechButton` in
 * the workbench glyph register (`size-8`, muted-foreground at rest) and hides
 * it when ASR is unavailable. While a recording is already active it stays
 * mounted via `hiddenWhenIdle` so the user can always stop it cleanly.
 */
export function VoiceButton({
  onTranscription,
  onActiveChange,
  disabled,
  testId = 'workbench-voice-button',
}: {
  onTranscription: (text: string) => void;
  onActiveChange?: (active: boolean) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const asrAvailable = useASRAvailable();
  const [active, setActive] = useState(false);
  const handleActiveChange = useCallback(
    (next: boolean) => {
      setActive(next);
      onActiveChange?.(next);
    },
    [onActiveChange],
  );
  if (!asrAvailable && !active) return null;
  return (
    <span data-testid={testId} className="inline-flex">
      <SpeechButton
        size="md"
        continuous
        disabled={disabled}
        hiddenWhenIdle={!asrAvailable}
        onActiveChange={handleActiveChange}
        onTranscription={onTranscription}
        className="data-[state=idle]:text-muted-foreground data-[state=idle]:hover:bg-muted data-[state=idle]:hover:text-foreground"
      />
    </span>
  );
}

/** The ids of the materials that the messages of a conversation carry. */
const attachedIn = (chat: readonly ChatNode[] = []) =>
  new Set(chat.flatMap((node) => node.materials ?? []).flatMap((sent) => sent.materialId ?? []));

/**
 * The knowledge base's sources for the `@` menu while it is open, matching
 * the typed query (debounced), marked for the conversation in `chat` and for
 * what is already staged. `undefined` while materials are not offered at all,
 * so the menu stays the classroom picker. Read again when the library changes;
 * empty when it cannot be reached.
 */
export function useMaterialMentions(input: {
  open: boolean;
  enabled: boolean;
  query: string;
  chat?: readonly ChatNode[];
  staged: readonly WorkbenchMaterial[];
}): MaterialMentionCandidate[] | undefined {
  const { open, query, chat, staged } = input;
  const libraryHidden = useIsHidden('library');
  const enabled = input.enabled && !libraryHidden;
  const [listing, setListing] = useState<{
    query: string;
    materials: Awaited<ReturnType<typeof searchMaterialLibrary>>;
  }>();
  useEffect(() => {
    if (!open || !enabled) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        controller?.abort();
        const { signal } = (controller = new AbortController());
        searchMaterialLibrary(query, signal)
          .catch(() => [])
          .then((materials) => {
            if (!signal.aborted) setListing({ query, materials });
          });
      }, 150);
    };
    read();
    const notifications = watchOwnerNotifications({
      onCaughtUp: read,
      onChange: ({ type }) => {
        if (type === 'material' || type === 'material-folder') read();
      },
    });
    return () => {
      clearTimeout(timer);
      controller?.abort();
      notifications.close();
    };
  }, [open, enabled, query]);
  const attachedIds = useMemo(() => attachedIn(chat), [chat]);
  if (!enabled) return undefined;
  return materialMentionCandidates(
    listing?.query === query ? listing.materials : [],
    attachedIds,
    new Set(staged.map((material) => material.materialId)),
  );
}
