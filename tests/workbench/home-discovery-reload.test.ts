// @vitest-environment jsdom
// Keep the .test.ts suffix: the repository's Vitest include intentionally
// discovers TypeScript tests with this extension.

import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listStages: vi.fn(),
  listFolders: vi.fn<() => Promise<unknown[]>>(async () => []),
  deleteStageData: vi.fn(async () => undefined),
  setStageFolder: vi.fn(async () => undefined),
  toastError: vi.fn(),
  gateOpen: true,
  watch: null as null | {
    onCaughtUp: () => void;
    onChange: (resource: { type: string; id: string }) => void;
  },
}));

vi.mock('@/lib/owner-notifications-client', () => ({
  watchOwnerNotifications: (handlers: NonNullable<typeof mocks.watch>) => {
    mocks.watch = handlers;
    return { live: () => true, close: () => (mocks.watch = null) };
  },
}));

vi.mock('@/components/access-code-guard', () => ({
  useAccessCodeGateOpen: () => mocks.gateOpen,
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('@/lib/store/media-generation', () => ({
  useMediaGenerationStore: {
    getState: () => ({ revokeObjectUrls: vi.fn() }),
    setState: vi.fn(),
  },
}));
vi.mock('@/lib/utils/stage-storage', () => ({
  listStages: mocks.listStages,
  listFolders: mocks.listFolders,
  deleteStageData: mocks.deleteStageData,
  setStageFolder: mocks.setStageFolder,
  createFolder: vi.fn(),
  renameFolder: vi.fn(),
  deleteFolder: vi.fn(),
  FolderNameError: class FolderNameError extends Error {},
  LIBRARY_CHANGED_EVENT: 'openmaic:library-changed',
}));
vi.mock('@/lib/utils/folder-name-validation', () => ({
  displayNameWidth: (value: string) => value.length,
  FOLDER_NAME_MAX_WIDTH: 30,
}));
vi.mock('@/lib/import/use-import-classroom', () => ({
  useImportClassroom: () => ({
    importing: false,
    fileInputRef: { current: null },
    triggerFileSelect: vi.fn(),
    handleFileChange: vi.fn(),
  }),
}));

import {
  LIBRARY_SETTLE_MS,
  useHomeDiscovery,
  type HomeDiscovery,
} from '@/lib/hooks/use-home-discovery';
import { LIBRARY_RETRY_MS } from '@/lib/hooks/use-library-recovery';

let root: Root | null = null;
let discovery: HomeDiscovery | null = null;

function Harness({ onDiscovery }: { onDiscovery: (value: HomeDiscovery) => void }) {
  const value = useHomeDiscovery({ mode: 'discover-only' });
  useEffect(() => onDiscovery(value), [onDiscovery, value]);
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const course = { id: 'stage-1', name: 'Generated course', updatedAt: 1 };

beforeEach(() => {
  discovery = null;
  mocks.gateOpen = true;
  mocks.listStages.mockReset().mockResolvedValue([course]);
  mocks.listFolders.mockClear();
  mocks.deleteStageData.mockClear();
  mocks.setStageFolder.mockClear();
  mocks.toastError.mockClear();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function mountDiscovery() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      createElement(Harness, {
        onDiscovery: (value) => {
          discovery = value;
        },
      }),
    ),
  );
  expect(discovery?.state).toBe('ready');
}

describe('home discovery authoritative reloads', () => {
  it('keeps a usable tree visible when a background reload fails, and says so', async () => {
    await mountDiscovery();
    mocks.listStages.mockRejectedValueOnce(new Error('transient'));

    await act(async () => discovery?.reload());

    expect(discovery?.state).toBe('ready');
    expect(discovery?.classrooms).toEqual([course]);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
  });

  it('puts a course back when neither its delete nor the next read gets through', async () => {
    await mountDiscovery();
    mocks.deleteStageData.mockRejectedValueOnce(new Error('down'));
    mocks.listStages.mockRejectedValueOnce(new Error('down'));

    await act(async () => discovery?.deleteCourse(course.id));

    expect(discovery?.classrooms).toEqual([course]);
  });

  it('follows what another window or the command line changes', async () => {
    vi.useFakeTimers();
    try {
      await mountDiscovery();
      const settle = () => act(async () => vi.advanceTimersByTimeAsync(LIBRARY_SETTLE_MS));
      const folder = { id: 'folder-1', name: 'Physics' };
      mocks.listStages.mockResolvedValue([]);
      mocks.listFolders.mockResolvedValueOnce([folder]);
      mocks.listStages.mockClear();

      // Several changes in a row are read once; a conversation is not the library's.
      mocks.watch!.onChange({ type: 'course', id: course.id });
      mocks.watch!.onChange({ type: 'folder', id: folder.id });
      await settle();
      expect(discovery?.classrooms).toEqual([]);
      expect(discovery?.folders).toEqual([folder]);
      expect(mocks.listStages).toHaveBeenCalledTimes(1);
      mocks.watch!.onChange({ type: 'session', id: 'session-1' });
      await settle();
      expect(mocks.listStages).toHaveBeenCalledTimes(1);

      // Changes missed while the connection was down.
      mocks.watch!.onCaughtUp();
      await settle();
      expect(mocks.listStages).toHaveBeenCalledTimes(2);

      // A hidden page waits until it is looked at.
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      mocks.watch!.onChange({ type: 'course', id: course.id });
      await settle();
      expect(mocks.listStages).toHaveBeenCalledTimes(2);
      hidden.mockRestore();
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(mocks.listStages).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let an in-flight pre-delete snapshot resurrect a deleted course', async () => {
    await mountDiscovery();
    const stale = deferred<(typeof course)[]>();
    mocks.listStages.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([]);

    let backgroundReload!: Promise<void>;
    let deletion!: Promise<boolean>;
    act(() => {
      backgroundReload = discovery!.reload();
      deletion = discovery!.deleteCourse(course.id);
    });
    stale.resolve([course]);
    await act(async () => Promise.all([backgroundReload, deletion]));

    expect(mocks.listStages).toHaveBeenCalledTimes(3);
    expect(discovery?.classrooms).toEqual([]);
  });

  it('does not let a stale folder reload hide a newer folder snapshot', async () => {
    await mountDiscovery();
    const stale = deferred<Array<{ id: string; name: string }>>();
    const latest = [{ id: 'folder-new', name: 'New folder' }];
    mocks.listFolders.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(latest);

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = discovery!.reload();
      second = discovery!.reload();
    });
    stale.resolve([]);
    await act(async () => Promise.all([first, second]));

    expect(mocks.listFolders).toHaveBeenCalledTimes(3);
    expect(discovery?.folders).toEqual(latest);
  });

  it('reports the folder list as loading until it lands, apart from the courses', async () => {
    const folders = deferred<Array<{ id: string; name: string }>>();
    mocks.listFolders.mockReturnValueOnce(folders.promise);

    await mountDiscovery();
    expect(discovery?.state).toBe('ready');
    expect(discovery?.foldersState).toBe('loading');

    await act(async () => folders.resolve([{ id: 'f1', name: 'Math' }]));
    expect(discovery?.foldersState).toBe('ready');
  });

  it('reports a failed first folder load, and keeps ready on a failed background one', async () => {
    mocks.listFolders.mockRejectedValueOnce(new Error('down'));
    await mountDiscovery();
    expect(discovery?.foldersState).toBe('error');

    await act(async () => discovery?.reload());
    expect(discovery?.foldersState).toBe('ready');

    mocks.listFolders.mockRejectedValueOnce(new Error('transient'));
    await act(async () => discovery?.reload());
    expect(discovery?.foldersState).toBe('ready');
  });
});

describe('home discovery while the library cannot be read', () => {
  afterEach(() => vi.useRealTimers());

  const mount = async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(createElement(Harness, { onDiscovery: (value) => void (discovery = value) })),
    );
  };

  it('stays in the error state while it reads again by itself, until that works', async () => {
    vi.useFakeTimers();
    mocks.listStages
      .mockReset()
      .mockRejectedValueOnce(new Error('down'))
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue([course]);
    await mount();
    expect(discovery?.state).toBe('error');

    await act(async () => vi.advanceTimersByTimeAsync(LIBRARY_RETRY_MS));
    expect(mocks.listStages).toHaveBeenCalledTimes(2);
    expect(discovery?.state).toBe('error');

    await act(async () => vi.advanceTimersByTimeAsync(LIBRARY_RETRY_MS));
    expect(discovery?.state).toBe('ready');
    expect(discovery?.classrooms).toEqual([course]);

    await act(async () => vi.advanceTimersByTimeAsync(LIBRARY_RETRY_MS * 3));
    expect(mocks.listStages).toHaveBeenCalledTimes(3);
    // The page shows the failure where the list would be, not in a message.
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('keeps the list and says so once per outage', async () => {
    vi.useFakeTimers();
    await mount();
    mocks.listStages.mockRejectedValue(new Error('down'));
    await act(async () => discovery?.reload());
    await act(async () => vi.advanceTimersByTimeAsync(LIBRARY_RETRY_MS * 3));
    expect(discovery?.classrooms).toEqual([course]);
    expect(mocks.listStages).toHaveBeenCalledTimes(5);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);

    mocks.listStages.mockResolvedValue([course]);
    await act(async () => vi.advanceTimersByTimeAsync(LIBRARY_RETRY_MS));
    mocks.listStages.mockRejectedValue(new Error('down'));
    await act(async () => discovery?.reload());
    expect(mocks.toastError).toHaveBeenCalledTimes(2);
  });
});

describe('home discovery behind an access-code gate', () => {
  it('does not load or report a persistence error while the gate is closed', async () => {
    mocks.gateOpen = false;
    mocks.listStages.mockRejectedValue(new Error('HTTP 401'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = () =>
      root?.render(
        createElement(Harness, {
          onDiscovery: (value) => {
            discovery = value;
          },
        }),
      );
    await act(async () => render());

    expect(mocks.listStages).not.toHaveBeenCalled();
    expect(mocks.listFolders).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(discovery?.state).toBe('loading');

    mocks.gateOpen = true;
    mocks.listStages.mockReset().mockResolvedValue([course]);
    await act(async () => render());

    expect(mocks.listStages).toHaveBeenCalledTimes(1);
    expect(discovery?.state).toBe('ready');
    expect(discovery?.classrooms).toEqual([course]);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
