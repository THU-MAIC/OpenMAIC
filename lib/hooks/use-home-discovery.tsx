'use client';

/**
 * The homepage course tree — owned here so BOTH home shells can mount it.
 *
 * `/` (the ordinary homepage) and `/workspace` (the Pro workspace) are
 * separate routes, so they cannot share a React element the way the old
 * page-local `proMode` flag did. What they share instead is this hook: one
 * definition of the classroom list, its loading/rename/delete/import
 * behaviour and the folder management built from it. The routes are mutually
 * exclusive, so exactly one live instance exists at any time — the rule that
 * matters is "never two mounted copies", not "one module".
 *
 * The workspace's My courses page reads `classrooms` from this same hook rather
 * than asking for the course list itself: two fetches of the same list can
 * disagree, and the page, the classroom tabs and the `@` picker must not.
 *
 * The reference (live deployment) also renders the Discover/featured feed
 * through this hook and branches on `isLiveMode`. This workspace is
 * self-deploy and single-owner: `listStages` reads the owner's library,
 * every course is the user's own (`isOwner` is absent), and there is no
 * Discover feed to render — the workspace's discover-only mode therefore
 * leaves the feed slot empty, exactly as the reference does outside live mode.
 */

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { toast } from 'sonner';
import { useAccessCodeGateOpen } from '@/components/access-code-guard';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useLibraryRecovery } from '@/lib/hooks/use-library-recovery';
import { createLogger } from '@/lib/logger';
import { useMediaGenerationStore } from '@/lib/store/media-generation';
import {
  listStages,
  deleteStageData,
  listFolders,
  createFolder,
  setStageFolder,
  type StageListItem,
} from '@/lib/utils/stage-storage';
import type { FolderRecord } from '@/lib/types/folder';
import { useImportClassroom } from '@/lib/import/use-import-classroom';
import { watchOwnerNotifications } from '@/lib/owner-notifications-client';
import { createCoalescedLatestLoader } from '@/lib/workbench/course-discovery-sync';

const log = createLogger('HomeDiscovery');

/** How long changes made elsewhere gather before the lists are read again. */
export const LIBRARY_SETTLE_MS = 1_000;

export type HomeDiscoveryState = 'loading' | 'ready' | 'error';

/**
 * What the mounting shell wants below its composer.
 *
 * `full` — the classic home: Discover + My Courses + folders + breadcrumb.
 * `discover-only` — the Pro workspace: the featured feed and nothing else,
 * because `/workspace` moved course management into its left nav tree and two
 * course managers on one screen contradict each other.
 *
 * This is a parameter rather than a second hook on purpose: both routes keep
 * ONE data layer (one `listStages`, one `listFolders`), and
 * only the rendered surface differs.
 */
export type HomeDiscoveryMode = 'full' | 'discover-only';

export interface HomeDiscoveryOptions {
  readonly mode?: HomeDiscoveryMode;
}

/** The subset of `StageListItem` the workspace reads. */
export interface DiscoveryCourse extends StageListItem {
  /** `false` = saved from Discover; `true`/absent = the user's own. */
  readonly isOwner?: boolean;
}

export interface HomeDiscovery {
  /** The user's classrooms, in the API's own order (newest-first is a view concern). */
  readonly classrooms: DiscoveryCourse[];
  /** Where `classrooms` is; `error` until a read works, once the first one failed. */
  readonly state: HomeDiscoveryState;
  /**
   * Where `folders` is, separately from `state`: the two lists load in
   * parallel, so a ready course list says nothing about the folder list.
   */
  readonly foldersState: HomeDiscoveryState;
  readonly reload: () => Promise<void>;
  /** Hidden ZIP file input — mount it anywhere in the shell. */
  readonly importInput: ReactElement;
  /** Open the mounted ZIP picker. Shared by the home library and Pro course tree. */
  readonly triggerImport: () => void;
  readonly importing: boolean;
  /** The user's folders, for shells that render their own course tree. */
  readonly folders: FolderRecord[];
  /**
   * Create a folder and add it to `folders`. Resolves the new folder; a refused
   * name rejects with the storage boundary's `FolderNameError`.
   */
  readonly createFolder: (name: string) => Promise<FolderRecord>;
  /** File a course into a folder, or out of one with `undefined`. */
  readonly moveCourse: (stageId: string, folderId: string | undefined) => Promise<void> | void;
  /**
   * Tombstone an authored course and remove it from this hook's list.
   * Resolves true when the delete landed, false when it failed (a failure is
   * toasted here and the authoritative list reloaded, so the caller can treat
   * it as "nothing was deleted").
   */
  readonly deleteCourse: (stageId: string) => Promise<boolean>;
}

export function useHomeDiscovery({
  mode: _mode = 'full',
}: HomeDiscoveryOptions = {}): HomeDiscovery {
  const { t } = useI18n();
  const [classrooms, setClassrooms] = useState<DiscoveryCourse[]>([]);
  const classroomsRef = useRef(classrooms);
  useEffect(() => {
    classroomsRef.current = classrooms;
  }, [classrooms]);
  const [state, setState] = useState<HomeDiscoveryState>('loading');

  // Course folders — folder navigation and the new-folder dialog ride along so
  // both home shells share one folder data layer.
  const [folders, setFolders] = useState<FolderRecord[]>([]);
  const [foldersState, setFoldersState] = useState<HomeDiscoveryState>('loading');
  /** Whether the last read of either list failed, also of one that is ready. */
  const [failedReads, setFailedReads] = useState({ courses: false, folders: false });

  // One coalesced loader per list, created lazily on first use (not during
  // render). A response is committed only when no newer request was made while
  // it was in flight, so an old course-list snapshot can never win.
  const classroomLoaderRef = useRef<(() => Promise<void>) | null>(null);
  const loadClassrooms = useCallback(() => {
    if (!classroomLoaderRef.current) {
      classroomLoaderRef.current = createCoalescedLatestLoader({
        load: listStages,
        commit: (list) => {
          setClassrooms(list);
          setState('ready');
          setFailedReads((prev) => ({ ...prev, courses: false }));
        },
        fail: (err) => {
          log.error('Failed to load classrooms:', err);
          // A list that was read stays: only one that never was is an error.
          setState((prev) => (prev === 'ready' ? prev : 'error'));
          setFailedReads((prev) => ({ ...prev, courses: true }));
        },
      });
    }
    return classroomLoaderRef.current();
  }, []);

  const folderLoaderRef = useRef<(() => Promise<void>) | null>(null);
  const loadFolders = useCallback(() => {
    if (!folderLoaderRef.current) {
      folderLoaderRef.current = createCoalescedLatestLoader({
        load: listFolders,
        commit: (list) => {
          setFolders(list);
          setFoldersState('ready');
          setFailedReads((prev) => ({ ...prev, folders: false }));
        },
        fail: (err) => {
          log.error('Failed to load folders:', err);
          setFoldersState((prev) => (prev === 'ready' ? prev : 'error'));
          setFailedReads((prev) => ({ ...prev, folders: true }));
        },
      });
    }
    return folderLoaderRef.current();
  }, []);

  const reload = useCallback(async () => {
    await Promise.all([loadClassrooms(), loadFolders()]);
  }, [loadClassrooms, loadFolders]);

  useLibraryRecovery({
    failed: failedReads.courses || failedReads.folders,
    shown: state === 'ready',
    read: reload,
  });

  // ZIP import. This build has no folder navigation (courses live in the
  // workspace's nav tree), so an import lands unfiled; the list refresh below
  // is the whole follow-up.
  const {
    importing: isImporting,
    fileInputRef: importFileInputRef,
    triggerFileSelect,
    handleFileChange: handleImportFileChange,
  } = useImportClassroom(async () => {
    // The import hook already toasts success; refresh the authoritative list
    // so the new course appears in every shell reading it.
    await loadClassrooms();
  });
  const triggerImport = () => {
    triggerFileSelect();
  };

  // Behind an access-code gate these reads are refused (401) until the code
  // is accepted, and a refused first load would surface as a persistence
  // error. Wait for the gate; the guard remounts this page once it opens.
  const gateOpen = useAccessCodeGateOpen();

  useEffect(() => {
    if (!gateOpen) return;
    // Clear stale media store to prevent cross-course thumbnail contamination.
    // The store may hold tasks from a previously visited classroom whose elementIds
    // (gen_img_1, etc.) collide with other courses' placeholders.
    useMediaGenerationStore.getState().revokeObjectUrls();
    useMediaGenerationStore.setState({ tasks: {} });

    void Promise.all([loadClassrooms(), loadFolders()]);

    const onAuthChange = () => {
      void loadClassrooms();
      void loadFolders();
    };
    window.addEventListener('auth-change', onAuthChange);
    return () => window.removeEventListener('auth-change', onAuthChange);
  }, [gateOpen, loadClassrooms, loadFolders]);

  // What another window, the command line or the agent changes. A hidden page
  // reads once it is looked at again.
  useEffect(() => {
    if (!gateOpen) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      timer = null;
      if (document.hidden) return;
      stale = false;
      void reload();
    };
    const announced = () => {
      stale = true;
      timer ??= setTimeout(read, LIBRARY_SETTLE_MS);
    };
    const onVisibility = () => {
      if (stale) announced();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const notifications = watchOwnerNotifications({
      onCaughtUp: announced,
      onChange: ({ type }) => {
        if (type === 'course' || type === 'folder') announced();
      },
    });
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      notifications.close();
      if (timer) clearTimeout(timer);
    };
  }, [gateOpen, reload]);

  const deleteCourse = useCallback(
    async (id: string): Promise<boolean> => {
      const removed = classroomsRef.current.find((course) => course.id === id);
      setClassrooms((prev) => prev.filter((course) => course.id !== id));
      try {
        await deleteStageData(id);
        // Invalidate any list snapshot that started before the optimistic
        // deletion, then converge on the authoritative post-delete list.
        await loadClassrooms();
        return true;
      } catch (err) {
        log.error('Failed to delete classroom:', err);
        toast.error(t('workspace.deleteFailed'));
        // Back before the read below, which may fail for the same reason.
        if (removed) {
          setClassrooms((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, removed]));
        }
        await loadClassrooms();
        return false;
      }
    },
    [loadClassrooms, t],
  );

  // ─── Folder handlers ────────────────────────────────────────────────
  const handleMoveCourse = async (stageId: string, folderId: string | undefined) => {
    // Optimistic update for snappy UI; the persistence call follows.
    setClassrooms((prev) => prev.map((c) => (c.id === stageId ? { ...c, folderId } : c)));
    try {
      await setStageFolder(stageId, folderId);
      // A generation-boundary refresh may still be in flight. Queue a newer
      // authoritative read so its pre-move snapshot cannot win afterwards.
      await loadClassrooms();
    } catch (err) {
      log.error('Failed to move course:', err);
      toast.error(t('classroom.moveFailed'));
      // Revert on failure.
      await loadClassrooms();
    }
  };

  const handleCreateFolder = useCallback(async (name: string) => {
    const folder = await createFolder(name);
    setFolders((prev) => [...prev, folder]);
    return folder;
  }, []);

  const importInput = (
    <input
      ref={importFileInputRef}
      type="file"
      accept=".zip"
      className="hidden"
      onChange={handleImportFileChange}
    />
  );

  return {
    classrooms,
    state,
    foldersState,
    reload,
    importInput,
    triggerImport,
    importing: isImporting,
    folders,
    createFolder: handleCreateFolder,
    moveCourse: handleMoveCourse,
    deleteCourse,
  };
}
