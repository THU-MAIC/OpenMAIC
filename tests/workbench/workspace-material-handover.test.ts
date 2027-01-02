// @vitest-environment jsdom
/**
 * The knowledge base page's hand-overs with the real shell and the real
 * composers behind it -- the paths a test of one component cannot see:
 *
 * - "chat with this material" twice beside a classroom starts the second
 *   conversation clean: no text or source of the first comes along;
 * - a home conversation whose POST was in flight when the teacher opened the
 *   knowledge base attaches under the page instead of being dropped;
 * - Escapes on the page never stop the run of the conversation it covers;
 * - a send or an upload still on its way when the teacher switches to another
 *   conversation never pulls them back or lands in that conversation's composer.
 */

import { act, createElement, type ReactNode } from 'react';
import {
  appendComposerText,
  COMPOSER_INPUT,
  composerText,
  setComposerText,
} from './_composer-driver';
import {
  createInitialSessionState,
  foldEvents,
  type ChatNode,
} from '@/lib/workbench/session-store';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { libraryAnswer, storedMaterial } from './_material-upload';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dropStagedAgentFix,
  peekStagedAgentFix,
  stageAgentFixForWorkspace,
} from '@/lib/workbench/agent-fix-handoff';

/** The messages the chat column shows as not sent, each with its notice after it. */
const unsent = () => mocks.transcript.filter((_, at) => mocks.transcript[at + 1]?.onRetry);
const retryUnsent = () => mocks.transcript.find((node) => node.onRetry)!.onRetry!();

interface MockSessionRow {
  readonly id: string;
  readonly stageId: string;
  readonly updatedAt: number;
  readonly createdAt?: number;
  readonly title?: string | null;
  readonly prompt?: string;
  readonly status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
}

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/material-upload', () => ({ uploadMaterialFile: upload }));

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  setPanelOpen: vi.fn(),
  setPlaybackOn: vi.fn(),
  startFirstMessage: vi.fn(),
  requestFullFetch: vi.fn(),
  updateSessions: vi.fn(),
  updateSessionTitle: vi.fn(),
  renameSession: vi.fn(),
  toastError: vi.fn(),
  /** What the chat column shows. */
  transcript: [] as ChatNode[],
  classroomMounts: 0,
  classroomProps: null as Record<string, unknown> | null,
  chatPaneProps: null as Record<string, unknown> | null,
  searchParams: new URLSearchParams('course=stage-1'),
  sessionRows: [] as readonly MockSessionRow[],
  sessionListState: 'ready' as 'loading' | 'ready' | 'error',
  ownerOptions: null as null | {
    onSessions: (rows: readonly MockSessionRow[], source?: 'incremental' | 'snapshot') => void;
    onSessionTitle?: (sessionId: string, title: string | null) => void;
    onState: (state: 'loading' | 'ready' | 'error') => void;
  },
  ownerClient: null as null | {
    emitSessionStatus: (sessionId: string) => void;
    reconcileSessions: (rows: readonly MockSessionRow[]) => void;
  },
  unconfirmedSessionTitles: new Map<string, string | null>(),
  navigate: (_to: string, _options?: { replace?: boolean }): void => {},
  courses: null as Record<string, unknown> | null,
  railProps: null as Record<string, unknown> | null,
  coursesPageProps: null as Record<string, unknown> | null,
  homeProps: null as Record<string, unknown> | null,
  libraryProps: null as Record<string, unknown> | null,
  stageStore: { isOwner: true, courseGenerating: false } as Record<string, unknown>,
  store: {
    chat: [] as ChatNode[],
    playbackOn: false,
    sessionId: null as string | null,
    status: 'succeeded' as
      | 'connecting'
      | 'queued'
      | 'running'
      | 'succeeded'
      | 'failed'
      | 'cancelled',
    attached: false,
    generationOpen: false,
    waitingKey: null as string | null,
    waitingArmed: false,
    stageId: null as string | null,
    libraryRevision: 0,
    stageLinkStageIds: [] as readonly string[],
    touchedStageIds: [] as readonly string[],
    replaying: false,
    replayedStageLinkCount: 0,
    pages: {} as Record<number, unknown>,
    panelOpen: false,
    courseTitle: null as string | null,
    sessionTitle: null as string | null,
    sessionPrompt: null as string | null,
  },
  setSessionTitle: vi.fn(),
  settlePendingStageSave: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/lib/generation-run-client/use-owner-runs', () => ({
  useOwnerRuns: () => ({ runs: [], forget: () => {} }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [mocks.searchParams, vi.fn()],
}));
vi.mock('@/lib/hooks/use-i18n', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useI18n: () => ({ t }) };
});
vi.mock('@/lib/hooks/use-theme', () => ({
  useTheme: () => ({ theme: 'system', setTheme: () => {} }),
}));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/lib/hooks/use-home-discovery', () => ({
  useHomeDiscovery: () => mocks.courses,
}));
vi.mock('@/lib/workbench/session-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench/session-store')>();
  const state = () => ({
    ...actual.useWorkbenchStore.getState(),
    ...mocks.store,
    attach: mocks.attach,
    detach: mocks.detach,
    setPanelOpen: mocks.setPanelOpen,
    setPlaybackOn: mocks.setPlaybackOn,
    setSessionTitle: mocks.setSessionTitle,
  });
  return {
    ...actual,
    useWorkbenchStore: Object.assign(
      (selector: (value: Record<string, unknown>) => unknown) => selector(state()),
      { getState: state },
    ),
  };
});
vi.mock('@/lib/workbench/session-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench/session-client')>();
  return {
    ...actual,
    workbenchSessions: { ...actual.workbenchSessions, renameSession: mocks.renameSession },
  };
});
vi.mock('@/lib/store/stage', () => ({
  useStageStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector(mocks.stageStore),
  settlePendingStageSave: mocks.settlePendingStageSave,
}));
vi.mock('@/lib/workbench/use-workbench-session', () => ({
  useStageFreshnessSync: vi.fn(),
  useWorkbenchStream: vi.fn(),
}));
vi.mock('@/lib/workbench/first-message-session', () => ({
  startConversationWithFirstMessage: mocks.startFirstMessage,
}));
vi.mock('@/lib/workbench/owner-session-client', () => ({
  OwnerSessionClient: class {
    private sessions: typeof mocks.sessionRows = [];
    private titleRevision = 0;
    private readonly titleMutations = new Map<
      string,
      { title: string | null; settled: boolean; revision: number }
    >(
      [...mocks.unconfirmedSessionTitles].map(([sessionId, title]) => [
        sessionId,
        { title, settled: false, revision: (this.titleRevision += 1) },
      ]),
    );

    constructor(
      private readonly options: {
        onSessions: (rows: readonly MockSessionRow[], source?: 'incremental' | 'snapshot') => void;
        onState: (state: 'loading' | 'ready' | 'error') => void;
      },
    ) {}
    start() {
      mocks.ownerOptions = this.options;
      mocks.ownerClient = this;
      this.sessions = mocks.sessionRows;
      this.options.onSessions(this.sessions, 'snapshot');
      this.options.onState(mocks.sessionListState);
    }
    stop() {}
    requestFullFetch = mocks.requestFullFetch;
    updateSessions(update: (sessions: typeof mocks.sessionRows) => typeof mocks.sessionRows) {
      mocks.updateSessions(update);
      this.sessions = update(this.sessions);
      this.options.onSessions(this.sessions);
    }
    updateSessionTitle(sessionId: string, title: string | null, settled: boolean) {
      mocks.updateSessionTitle(sessionId, title, settled);
      const revision = (this.titleRevision += 1);
      this.titleMutations.set(sessionId, { title, settled, revision });
      this.sessions = this.sessions.map((session) =>
        session.id === sessionId ? { ...session, title } : session,
      );
      this.options.onSessions(this.sessions);
      return revision;
    }
    isSessionTitleRevisionCurrent(sessionId: string, revision: number) {
      return this.titleMutations.get(sessionId)?.revision === revision;
    }
    getUnconfirmedSessionTitle(sessionId: string) {
      const mutation = this.titleMutations.get(sessionId);
      return mutation ? { title: mutation.title } : null;
    }
    emitSessionStatus(sessionId: string) {
      this.sessions = this.sessions.map((session) =>
        session.id === sessionId ? { ...session, status: 'succeeded' as const } : session,
      );
      this.options.onSessions(this.sessions);
    }
    reconcileSessions(rows: readonly MockSessionRow[]) {
      this.sessions = rows;
      this.options.onSessions(this.sessions, 'snapshot');
    }
  },
}));
// The settings dialog (owned by the shell) has its own tests.
vi.mock('@/components/settings', () => ({ SettingsDialog: () => null }));
vi.mock('@/components/workbench/workspace/WorkspaceRail', () => ({
  WorkspaceRail: (props: Record<string, unknown>) => {
    mocks.railProps = props;
    return null;
  },
}));
// The home composer itself, wired the way WorkspaceHome wires it.
vi.mock('@/components/workbench/workspace/WorkspaceHome', async () => {
  const { ProLaunchPanel } = await import('@/components/workbench/ProLaunchPanel');
  return {
    WorkspaceHome: (props: Record<string, unknown>) => {
      mocks.homeProps = props;
      return createElement(ProLaunchPanel, {
        focusSignal: props.composerReset as number,
        onSessionCreated: props.onOpenSession as (id: string) => void,
        onSessionCreatedAfterLeaving: props.onOpenSessionAfterLeaving as (id: string) => void,
        materialSeed: props.materialSeed as never,
        onMaterialSeedConsumed: props.onMaterialSeedConsumed as (key: number) => void,
      });
    },
  };
});
vi.mock('@/components/workbench/workspace/WorkspaceClassroomPane', async () => {
  const { useEffect } = await vi.importActual<typeof import('react')>('react');
  return {
    WorkspaceClassroomPane: (props: Record<string, unknown>) => {
      useEffect(() => {
        mocks.classroomMounts += 1;
      }, []);
      mocks.classroomProps = props;
      return createElement('div', { 'data-testid': 'classroom-pane' });
    },
  };
});
vi.mock('@/components/workbench/workspace/PaneTab', () => ({ PaneTab: () => null }));
// My courses carries the library's course actions (open, delete, the
// generating cards); the page itself is tested on its own.
vi.mock('@/components/workbench/workspace/WorkspaceCoursesPage', () => ({
  WorkspaceCoursesPage: (props: Record<string, unknown>) => {
    mocks.coursesPageProps = props;
    return createElement('main', { 'data-testid': 'workspace-courses-page' });
  },
}));
/** Open My courses from the rail and hand back the page's props. */
const openMyCourses = async (): Promise<Record<string, unknown>> => {
  await act(async () => (mocks.railProps!.onOpenView as (view: string) => void)('courses'));
  expect(mocks.coursesPageProps).not.toBeNull();
  return mocks.coursesPageProps!;
};
vi.mock('@/components/workbench/workspace/MaterialLibraryPage', () => ({
  MaterialLibraryPage: (props: Record<string, unknown>) => {
    mocks.libraryProps = props;
    return createElement('main', { 'data-testid': 'pro-workspace-library' });
  },
}));
vi.mock('@/components/workbench/workspace/ResizeHandle', () => ({ ResizeHandle: () => null }));

import { Images, Plus } from 'lucide-react';
import {
  WorkbenchShellExtensionsProvider,
  type WorkbenchShellExtensions,
} from '@/lib/workbench/shell-extensions';
import { WorkspaceShell } from '@/components/workbench/workspace/WorkspaceShell';
import { COURSE_TABS_STORAGE_KEY } from '@/lib/workbench/workspace-course-tabs';
import { runtimeRefusal, sessionReceipt } from '../helpers/session-command-answers';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const classroom = (id: string) => ({ id, name: `${id} name`, sceneCount: 3, isOwner: true });

const render = async (node: ReactNode = createElement(WorkspaceShell)) => {
  container ??= document.createElement('div');
  if (!container.parentNode) document.body.appendChild(container);
  root ??= createRoot(container);
  await act(async () => root?.render(node));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  // jsdom has none; the picker keeps its highlighted row in view.
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.navigate = (to, options) =>
    void (options?.replace ? mocks.routerReplace : mocks.routerPush)(to);
  vi.spyOn(window.history, 'pushState').mockImplementation((_state, _unused, url) => {
    mocks.routerPush(String(url));
  });
  vi.spyOn(window.history, 'replaceState').mockImplementation((_state, _unused, url) => {
    mocks.routerReplace(String(url));
  });
  mocks.courses = {
    classrooms: [classroom('stage-1')],
    folders: [],
    state: 'ready',
    reload: vi.fn(() => Promise.resolve()),
    importInput: null,
    moveCourse: vi.fn(),
    deleteCourse: vi.fn(),
  };
  mocks.classroomProps = null;
  mocks.classroomMounts = 0;
  mocks.chatPaneProps = null;
  mocks.railProps = null;
  mocks.coursesPageProps = null;
  mocks.homeProps = null;
  mocks.libraryProps = null;
  mocks.searchParams = new URLSearchParams('course=stage-1');
  mocks.sessionRows = [];
  mocks.sessionListState = 'ready';
  mocks.ownerOptions = null;
  mocks.ownerClient = null;
  mocks.unconfirmedSessionTitles.clear();
  mocks.store.chat = [];
  mocks.store.sessionId = null;
  mocks.store.stageId = null;
  mocks.store.status = 'succeeded';
  mocks.store.sessionTitle = null;
  mocks.store.sessionPrompt = null;
  mocks.store.stageLinkStageIds = [];
  mocks.store.replayedStageLinkCount = 0;
  mocks.store.touchedStageIds = [];
  mocks.stageStore = { isOwner: true, courseGenerating: false };
  mocks.routerPush.mockClear();
  mocks.routerReplace.mockClear();
  mocks.requestFullFetch.mockClear();
  mocks.updateSessions.mockClear();
  mocks.updateSessionTitle.mockClear();
  mocks.renameSession.mockReset();
  mocks.toastError.mockReset();
  mocks.setSessionTitle.mockReset();
  mocks.setSessionTitle.mockImplementation((title: string | null) => {
    mocks.store.sessionTitle = title;
  });
  mocks.startFirstMessage.mockReset();
  mocks.startFirstMessage.mockResolvedValue({
    sessionId: 'session-new',
    elementRefsAccepted: true,
  });
  mocks.settlePendingStageSave.mockReset();
  mocks.settlePendingStageSave.mockResolvedValue(undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => [] })),
  );
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  // Collapse is a remembered preference, so a test that folds a pane must not
  // leave it folded for the next one.
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.mock('@/lib/workbench/agent-skills', () => ({
  useAgentSkills: () => ({ skills: [], loading: false, error: null, reload: async () => {} }),
  invalidateAgentSkills: async () => {},
}));
vi.mock('@/components/workbench/chat/chat-timeline', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    ChatTimeline: ({ chat }: { chat: ChatNode[] }) => {
      useLayoutEffect(() => {
        mocks.transcript = chat;
        return () => {
          mocks.transcript = [];
        };
      }, [chat]);
      return null;
    },
  };
});
vi.mock('@/components/workbench/chat/autoscroll', () => ({
  useWorkbenchAutoscroll: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    isNearBottom: true,
    scrollToBottom: async () => {},
  }),
}));

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const fetchCalls: { url: string; method: string }[] = [];
function serve(post?: Fetch) {
  fetchCalls.length = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      fetchCalls.push({ url, method });
      if (method === 'POST' && post) return post(input, init);
      if (url === '/api/agent/runtime') return Response.json({ enabled: true });
      return Response.json([]);
    }),
  );
}
const type = async (textarea: HTMLElement, text: string) => {
  await act(async () => {
    setComposerText(textarea, text);
  });
};
const openLibrary = () =>
  act(async () => (mocks.railProps!.onOpenView as (view: string) => void)('library'));
const chatWith = async (id: string) => {
  await openLibrary();
  await act(async () =>
    (mocks.libraryProps!.onChatWithMaterial as (material: unknown) => void)({
      materialId: id,
      name: `${id}.pdf`,
      bytes: 3,
    }),
  );
};

describe('registered home and launch pages', () => {
  const host: WorkbenchShellExtensions = {
    homeView: 'gallery',
    newSessionView: 'compose',
    navItems: [
      {
        id: 'gallery',
        label: 'Gallery',
        icon: Images,
        render: ({ openView }) =>
          createElement('button', { onClick: () => openView('compose') }, 'Browse'),
      },
      {
        id: 'compose',
        label: 'Compose',
        icon: Plus,
        render: ({ materialSeed }) =>
          createElement('main', null, materialSeed?.material.name ?? 'Start here'),
      },
    ],
  };

  const mount = () =>
    render(
      createElement(
        WorkbenchShellExtensionsProvider,
        { value: host },
        createElement(WorkspaceShell),
      ),
    );
  it('routes home, launch, shortcuts and source handovers without mounting a second composer', async () => {
    serve();
    mocks.searchParams = new URLSearchParams();
    await mount();
    expect(mocks.homeProps).toBeNull();
    expect(mocks.railProps!.onOpenGuide).toBeUndefined();
    const page = (id: string) =>
      container!.querySelector('[data-testid="workspace-host-view-' + id + '"]');
    expect(page('gallery')?.textContent).toBe('Browse');
    await act(async () => page('gallery')!.querySelector('button')!.click());
    expect(page('compose')?.textContent).toBe('Start here');
    await act(async () => (mocks.railProps!.onGoHome as () => void)());
    expect(page('gallery')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true }));
    });
    expect(page('compose')).not.toBeNull();
    await chatWith('A');
    expect(page('compose')?.textContent).toBe('A.pdf');
    expect(mocks.homeProps).toBeNull();
  });

  it('keeps the standard composer accessible if the configured creation page is absent', async () => {
    serve();
    mocks.searchParams = new URLSearchParams();
    await render(
      createElement(
        WorkbenchShellExtensionsProvider,
        { value: { ...host, newSessionView: 'missing' } },
        createElement(WorkspaceShell),
      ),
    );
    expect(mocks.homeProps).not.toBeNull();
    expect(mocks.railProps!.onOpenGuide).toBeTypeOf('function');
  });

  it('keeps classroom edits and their attachments in the conversation beside the open course', async () => {
    serve();
    await mount();
    await chatWith('B');
    expect(container!.textContent).toContain('B.pdf');
    expect(container!.textContent).not.toContain('Start here');
    expect(mocks.classroomMounts).toBe(1);
  });
});

describe('chat with this material, twice beside a classroom', () => {
  it('starts the second conversation clean: only its own source, no earlier text', async () => {
    serve();
    await render();
    await chatWith('A');
    expect(container!.textContent).toContain('A.pdf');
    await type(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!, 'Old draft A');

    await chatWith('B');
    expect(composerText(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!)).toBe('');
    expect(container!.textContent).toContain('B.pdf');
    expect(container!.textContent).not.toContain('A.pdf');

    await type(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!, 'About B');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="workbench-send"]')!.click(),
    );
    expect(mocks.startFirstMessage).toHaveBeenCalledTimes(1);
    const sent = mocks.startFirstMessage.mock.calls[0][0] as {
      text: string;
      materials: { materialId: string }[];
    };
    expect(sent.text).toBe('About B');
    expect(sent.materials.map((material) => material.materialId)).toEqual(['B']);
  });
});

describe('an upload still in flight when the next hand-over arrives', () => {
  async function uploadOldThenMaybeHandOver(handOver: boolean) {
    const uploaded = deferred<ReturnType<typeof storedMaterial>>();
    upload.mockReturnValue(uploaded.promise);
    serve();
    await render();
    await chatWith('A');
    const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File(['old'], 'old.pdf', { type: 'application/pdf' })],
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => expect(upload).toHaveBeenCalled());
    if (handOver) await chatWith('B');
    await act(async () => uploaded.resolve(storedMaterial('old-upload', 'old.pdf')));
    await type(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!, 'Send now');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="workbench-send"]')!.click(),
    );
    expect(mocks.startFirstMessage).toHaveBeenCalledTimes(1);
    const sent = mocks.startFirstMessage.mock.calls[0][0] as {
      materials: { materialId: string }[];
    };
    return sent.materials.map((material) => material.materialId);
  }

  it('joins the draft it was picked in', async () => {
    expect(await uploadOldThenMaybeHandOver(false)).toEqual(['A', 'old-upload']);
  });

  it('stays out of the new conversation', async () => {
    expect(await uploadOldThenMaybeHandOver(true)).toEqual(['B']);
  });
});

describe('the phone’s bottom tabs', () => {
  const onPhone = () =>
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  const byId = (id: string) => container!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const tabIds = () =>
    [...byId('pro-mobile-tabs')!.children].map((tab) => tab.getAttribute('data-testid'));
  const tap = (id: string) => act(async () => byId(id)!.click());

  it('keeps the draft while the other tabs are open, and clears it only for a fresh home', async () => {
    onPhone();
    serve();
    mocks.searchParams = new URLSearchParams();
    await render();
    expect(tabIds()).toEqual(['pro-mobile-tab-home', 'pro-mobile-tab-my']);
    const composer = container!.querySelector<HTMLElement>(COMPOSER_INPUT)!;
    await type(composer, 'Half a lesson');

    await tap('pro-mobile-tab-my');
    expect(mocks.homeProps!.hidden).toBe(true);
    expect(byId('pro-mobile-tab-my')!.getAttribute('aria-current')).toBe('page');
    await tap('workspace-mobile-my-courses');
    expect(byId('workspace-courses-page')).not.toBeNull();
    expect(byId('pro-mobile-tab-my')!.getAttribute('aria-current')).toBe('page');

    await tap('pro-mobile-tab-home');
    expect(mocks.homeProps!.hidden).toBe(false);
    expect(container!.querySelector(COMPOSER_INPUT)).toBe(composer);
    expect(composerText(composer)).toBe('Half a lesson');
  });

  it('puts the host’s phone tabs between Home and My, and only those', async () => {
    onPhone();
    serve();
    mocks.searchParams = new URLSearchParams('view=gallery');
    const page = (id: string, phoneTab?: boolean) => ({
      id,
      label: id,
      icon: Images,
      phoneTab,
      render: () => id,
    });
    const value = { navItems: [page('gallery', true), page('reports')] };
    await render(
      createElement(WorkbenchShellExtensionsProvider, { value }, createElement(WorkspaceShell)),
    );
    expect(tabIds()).toEqual([
      'pro-mobile-tab-home',
      'pro-mobile-tab-gallery',
      'pro-mobile-tab-my',
    ]);
    expect(byId('pro-mobile-tab-gallery')!.getAttribute('aria-current')).toBe('page');
    await act(async () => (mocks.railProps!.onOpenView as (view: string) => void)('reports'));
    expect(byId('pro-mobile-tabs')).toBeNull();
  });

  it('stays off a conversation, and off wider screens, where My opens home', async () => {
    onPhone();
    serve();
    mocks.searchParams = new URLSearchParams('course=stage-1');
    await render();
    expect(byId('pro-mobile-tabs')).toBeNull();
    await act(async () => root!.unmount());
    root = null;

    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    mocks.searchParams = new URLSearchParams('view=my');
    await render();
    expect(byId('pro-mobile-tabs')).toBeNull();
    expect(byId('workspace-mobile-my')).toBeNull();
    expect(mocks.routerReplace).toHaveBeenLastCalledWith('/workspace');
  });
});

it('keeps a session started 24 ms after skipping the first-run tour', async () => {
  vi.useFakeTimers();
  try {
    serve(async () => sessionReceipt('session-created'));
    mocks.searchParams = new URLSearchParams();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 768px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    await render(
      createElement(
        WorkbenchShellExtensionsProvider,
        { value: { guideCourse: false } },
        createElement(WorkspaceShell),
      ),
    );
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="workspace-tour-skip"]')!.click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(24));
    await type(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!, 'Teach A');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="pro-launch-start"]')!.click(),
    );
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?session=session-created');
    mocks.routerPush.mockClear();
    mocks.routerReplace.mockClear();

    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(document.querySelector('[data-testid="workspace-tour"]')).toBeNull();
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="pro-launch-panel"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

describe('a home conversation created while the knowledge base was opened', () => {
  async function sendFromHome() {
    mocks.searchParams = new URLSearchParams();
    const created = deferred<Response>();
    serve(() => created.promise);
    await render();
    await type(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!, 'Teach A');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="pro-launch-start"]')!.click(),
    );
    expect(fetchCalls.filter((call) => call.method === 'POST')).toHaveLength(1);
    return () => act(async () => created.resolve(sessionReceipt('session-created')));
  }

  it('opens the conversation when the composer is still there', async () => {
    const answer = await sendFromHome();
    await answer();
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?session=session-created');
  });

  it('attaches it under the page, which stays', async () => {
    const answer = await sendFromHome();
    await openLibrary();
    expect(container!.querySelector('[data-testid="pro-launch-panel"]')).toBeNull();
    mocks.routerReplace.mockClear();
    await answer();
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-created&view=library',
    );
  });

  it('leaves it in the rail when the teacher went home and opened the page again', async () => {
    const answer = await sendFromHome();
    await openLibrary();
    await act(async () => (mocks.railProps!.onGoHome as () => void)());
    expect(container!.querySelector('[data-testid="pro-launch-panel"]')).not.toBeNull();
    await type(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!, 'A new draft');
    await openLibrary();
    mocks.routerPush.mockClear();
    mocks.routerReplace.mockClear();
    await answer();
    expect([...mocks.routerPush.mock.calls, ...mocks.routerReplace.mock.calls]).toEqual([]);
  });

  it('leaves it in the rail when the teacher moved on to a classroom', async () => {
    const answer = await sendFromHome();
    const page = await openMyCourses();
    await act(async () => (page.onOpenCourse as (id: string) => void)('stage-1'));
    expect(container!.querySelector('[data-testid="pro-launch-panel"]')).toBeNull();
    mocks.routerPush.mockClear();
    mocks.routerReplace.mockClear();
    await answer();
    expect([...mocks.routerPush.mock.calls, ...mocks.routerReplace.mock.calls]).toEqual([]);
  });
});

describe('Escapes on the knowledge base page', () => {
  const doubleEscape = () =>
    act(async () => {
      for (let i = 0; i < 2; i += 1) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
  const cancels = () => fetchCalls.filter((call) => call.url.endsWith('/cancel'));

  beforeEach(() => {
    mocks.searchParams = new URLSearchParams('session=ses-live');
    mocks.store.sessionId = 'ses-live';
    mocks.store.status = 'running';
  });

  it('stop the run on screen, as before', async () => {
    serve(async () => sessionReceipt('ses-live'));
    await render();
    await doubleEscape();
    expect(cancels()).toEqual([{ url: '/api/v1/sessions/ses-live/cancel', method: 'POST' }]);
  });

  it('never stop the run the page covers', async () => {
    serve(async () => sessionReceipt('ses-live'));
    await render();
    await openLibrary();
    await doubleEscape();
    expect(cancels()).toEqual([]);
  });
});

describe('a draft message still on its way when the next hand-over arrives', () => {
  type Started = { sessionId: string; elementRefsAccepted: boolean };
  const started = (sessionId: string): Started => ({
    sessionId,
    elementRefsAccepted: true,
  });
  const textarea = () => container!.querySelector<HTMLElement>(COMPOSER_INPUT)!;
  const sendButton = () =>
    container!.querySelector<HTMLButtonElement>('[data-testid="workbench-send"]');
  const send = () => act(async () => sendButton()!.click());
  const attachedTo = (sessionId: string) =>
    [...mocks.routerPush.mock.calls, ...mocks.routerReplace.mock.calls].some(([url]) =>
      String(url).includes(`session=${sessionId}`),
    );

  /** Beside classroom stage-1: hand over A, send about it, and keep that send pending. */
  async function sendAboutA() {
    const sendingA = deferred<Started>();
    mocks.startFirstMessage.mockImplementationOnce(() => sendingA.promise);
    serve();
    await render();
    await chatWith('A');
    await type(textarea(), 'About A');
    await send();
    expect(mocks.startFirstMessage).toHaveBeenCalledTimes(1);
    return sendingA;
  }

  it('control: nobody superseded it, so its success attaches the conversation', async () => {
    const sendingA = await sendAboutA();
    await act(async () => sendingA.resolve(started('session-A')));
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-A&course=stage-1',
    );
  });

  it('control: nobody superseded it, so its failure shows in place and goes again as the same command', async () => {
    const sendingA = await sendAboutA();
    await act(async () => sendingA.reject(new Error('send A failed')));
    expect(unsent()).toMatchObject([{ text: 'About A', materials: [{ name: 'A.pdf' }] }]);
    expect(composerText(textarea())).toBe('');
    expect(mocks.toastError).not.toHaveBeenCalled();

    mocks.startFirstMessage.mockResolvedValueOnce(started('session-A'));
    await act(async () => retryUnsent());
    const [first, again] = mocks.startFirstMessage.mock.calls.map(([message]) => message);
    expect(again).toMatchObject({ text: first.text, command: first.command });
    expect(again.materials).toEqual(first.materials);
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-A&course=stage-1',
    );
    expect(unsent()).toEqual([]);
  });

  it('a late success stays in the rail and does not take the new draft over', async () => {
    const sendingA = await sendAboutA();
    await chatWith('B');
    // The new draft is free at once: no STOP left over from A, and it can send.
    expect(container!.querySelector('[data-testid="workbench-stop"]')).toBeNull();
    expect(composerText(textarea())).toBe('');
    expect(container!.textContent).toContain('B.pdf');
    await type(textarea(), 'Typing about B');
    mocks.requestFullFetch.mockClear();

    await act(async () => sendingA.resolve(started('session-A')));
    // Created, so the rail reloads; not attached, and the draft is untouched.
    expect(mocks.requestFullFetch).toHaveBeenCalled();
    expect(attachedTo('session-A')).toBe(false);
    expect(composerText(textarea())).toBe('Typing about B');
    expect(container!.textContent).toContain('B.pdf');

    // B's message starts its own conversation, with B's source alone.
    mocks.startFirstMessage.mockResolvedValueOnce(started('session-B'));
    await send();
    const sentB = mocks.startFirstMessage.mock.calls[1][0] as {
      text: string;
      materials: { materialId: string }[];
    };
    expect(sentB.text).toBe('Typing about B');
    expect(sentB.materials.map((material) => material.materialId)).toEqual(['B']);
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-B&course=stage-1',
    );
  });

  it('a late failure shows in the chat, and its text never lands in the new draft', async () => {
    const sendingA = await sendAboutA();
    await chatWith('B');
    await type(textarea(), 'Typing about B');

    await act(async () => sendingA.reject(new Error('send A failed')));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(unsent()).toMatchObject([{ text: 'About A' }]);
    expect(composerText(textarea())).toBe('Typing about B');
    expect(container!.textContent).toContain('B.pdf');
    expect(container!.textContent).not.toContain('A.pdf');
    expect(container!.querySelector('[data-testid="workbench-stop"]')).toBeNull();
  });

  it('a late completion does not release the new draft while its own send is pending', async () => {
    const sendingA = await sendAboutA();
    await chatWith('B');
    const sendingB = deferred<Started>();
    mocks.startFirstMessage.mockImplementationOnce(() => sendingB.promise);
    await type(textarea(), 'About B');
    await send();
    expect(mocks.startFirstMessage).toHaveBeenCalledTimes(2);

    expect(container!.querySelector('[data-testid="workbench-stop"]')).not.toBeNull();

    await act(async () => sendingA.resolve(started('session-A')));
    // B is still on its way: its STOP stays, and a second send (Enter) must not slip through.
    expect(container!.querySelector('[data-testid="workbench-stop"]')).not.toBeNull();
    await type(textarea(), 'Again');
    await act(async () => {
      textarea().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(mocks.startFirstMessage).toHaveBeenCalledTimes(2);

    await act(async () => sendingB.resolve(started('session-B')));
    expect(attachedTo('session-A')).toBe(false);
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-B&course=stage-1',
    );
  });

  it('home: a pending home message is not attached once a hand-over opened a new home draft', async () => {
    mocks.searchParams = new URLSearchParams();
    const created = deferred<Response>();
    serve(() => created.promise);
    await render();
    await type(textarea(), 'Teach A');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="pro-launch-start"]')!.click(),
    );
    await chatWith('B');
    expect(container!.querySelector('[data-testid="pro-launch-panel"]')).not.toBeNull();
    expect(container!.textContent).toContain('B.pdf');
    mocks.routerPush.mockClear();
    mocks.routerReplace.mockClear();

    await act(async () => created.resolve(sessionReceipt('session-A')));
    expect([...mocks.routerPush.mock.calls, ...mocks.routerReplace.mock.calls]).toEqual([]);
    expect(container!.textContent).toContain('B.pdf');
    expect(composerText(textarea())).toBe('');
  });
});

describe('a request still on its way when the teacher switches conversation', () => {
  type Started = { sessionId: string; elementRefsAccepted: boolean };
  type StartInput = {
    text: string;
    materials: { materialId: string }[];
    onCreated?: (sessionId: string) => void;
  };
  const started = (sessionId: string): Started => ({
    sessionId,
    elementRefsAccepted: true,
  });
  const textarea = () => container!.querySelector<HTMLElement>(COMPOSER_INPUT)!;
  const sendButton = () =>
    container!.querySelector<HTMLButtonElement>('[data-testid="workbench-send"]');
  const stopButton = () => container!.querySelector('[data-testid="workbench-stop"]');
  const send = () => act(async () => sendButton()!.click());
  const attachedTo = (sessionId: string) =>
    [...mocks.routerPush.mock.calls, ...mocks.routerReplace.mock.calls].some(([url]) =>
      String(url).includes(`session=${sessionId}`),
    );
  const pick = (name: string) =>
    act(async () => {
      const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [
          new File(['x'], name, { type: name.endsWith('.png') ? 'image/png' : 'application/pdf' }),
        ],
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  /** A browsed course shows alone: "Edit with AI" puts a draft beside it. */
  const talkAboutCourse = () =>
    act(async () => (mocks.classroomProps!.onTalkAboutCourse as () => void)());
  /** The store follows the panes, as the real one does once it attaches. */
  const followPanes = async () => {
    await act(async () => {});
    await render();
  };
  /** The teacher opens the existing conversation B from the rail. */
  const openB = async () => {
    await act(async () => (mocks.railProps!.onOpenSession as (id: string) => void)('session-B'));
    await followPanes();
    expect(mocks.store.sessionId).toBe('session-B');
  };
  const sentToB = () => fetchCalls.filter((call) => call.url === '/api/v1/sessions/session-B/send');

  let uploads: Map<string, ReturnType<typeof deferred<ReturnType<typeof storedMaterial>>>>;
  let messageBodies: {
    url: string;
    key: string | null;
    body: { text?: string; materialIds?: string[] };
  }[];
  let messageAnswers: ReturnType<typeof deferred<Response>>[];
  let cancelAnswers: ReturnType<typeof deferred<Response>>[];

  beforeEach(() => {
    uploads = new Map();
    upload.mockReset().mockImplementation(({ name }: File) => {
      const answer = deferred<ReturnType<typeof storedMaterial>>();
      uploads.set(name, answer);
      return answer.promise;
    });
    messageBodies = [];
    messageAnswers = [];
    cancelAnswers = [];
    mocks.attach.mockImplementation((sessionId: string) => {
      mocks.store.sessionId = sessionId;
    });
    mocks.detach.mockImplementation(() => {
      mocks.store.sessionId = null;
    });
    serve(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/cancel')) {
        const answer = deferred<Response>();
        cancelAnswers.push(answer);
        return answer.promise;
      }
      if (url.endsWith('/send')) {
        messageBodies.push({
          url,
          key: new Headers(init?.headers).get('idempotency-key'),
          body: JSON.parse(String(init?.body)),
        });
        const answer = deferred<Response>();
        messageAnswers.push(answer);
        return answer.promise;
      }
      return sessionReceipt('session-S');
    });
    // The library B's document is picked from.
    const served = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) =>
          libraryAnswer(String(input), 'B-doc', 'b-notes.pdf') ?? served(input, init),
      ),
    );
  });

  afterEach(() => {
    mocks.attach.mockReset();
    mocks.detach.mockReset();
    mocks.store.status = 'succeeded';
  });

  /** Beside classroom stage-1 with no conversation yet: attach a document and send about it. */
  async function sendAboutA(start: (input: StartInput) => Promise<Started>) {
    mocks.startFirstMessage.mockImplementationOnce(start);
    await render();
    await talkAboutCourse();
    await pick('a-notes.pdf');
    await act(async () =>
      uploads.get('a-notes.pdf')!.resolve(storedMaterial('A-doc', 'a-notes.pdf')),
    );
    expect(container!.textContent).toContain('a-notes.pdf');
    await type(textarea(), 'About A');
    await send();
    expect(mocks.startFirstMessage).toHaveBeenCalledTimes(1);
    const sent = mocks.startFirstMessage.mock.calls[0][0] as StartInput;
    expect(sent.materials.map((item) => item.materialId)).toEqual(['A-doc']);
    expect(stopButton()).not.toBeNull();
  }

  /** B's draft once its document is picked: the pick is written in as a mention. */
  const B_DRAFT = 'Typing in B @b-notes.pdf ';

  /** In B: type a draft and attach a document the library already holds. */
  async function draftInB() {
    expect(stopButton()).toBeNull();
    await type(textarea(), 'Typing in B');
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[data-testid="workbench-mention-button"]')!
        .click(),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 230)));
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[data-testid="workbench-material-option-B-doc"]')!
        .click(),
    );
    expect(container!.textContent).toContain('b-notes.pdf');
    mocks.routerPush.mockClear();
    mocks.routerReplace.mockClear();
  }

  /** B's own message carries B's draft and B's document, nothing of A's. */
  async function sendInB() {
    await send();
    expect(sentToB()).toHaveLength(1);
    // The picked document is named in the sentence, where it was written.
    expect(messageBodies.at(-1)!.body.text).toBe('Typing in B @b-notes.pdf');
    expect(messageBodies.at(-1)!.body.materialIds).toEqual(['B-doc']);
  }

  it('a late creation stays in the rail and leaves B, its draft and its document alone', async () => {
    const sendingA = deferred<Started>();
    await sendAboutA(() => sendingA.promise);
    await openB();
    // A's document went with A's message; it is not one of B's.
    expect(container!.textContent).not.toContain('a-notes.pdf');
    await draftInB();

    mocks.requestFullFetch.mockClear();
    await act(async () => sendingA.resolve(started('session-A')));
    await followPanes();
    expect(mocks.requestFullFetch).toHaveBeenCalled();
    expect(attachedTo('session-A')).toBe(false);
    expect(mocks.store.sessionId).toBe('session-B');
    expect(composerText(textarea())).toBe(B_DRAFT);
    expect(container!.textContent).toContain('b-notes.pdf');
    await sendInB();
  });

  it('a late failure is reported but never refills B', async () => {
    const sendingA = deferred<Started>();
    await sendAboutA(() => sendingA.promise);
    await openB();
    await draftInB();

    await act(async () => sendingA.reject(new Error('send A failed')));
    await followPanes();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(unsent()).toEqual([]);
    expect(attachedTo('session-A')).toBe(false);
    expect(composerText(textarea())).toBe(B_DRAFT);
    expect(container!.textContent).toContain('b-notes.pdf');
    expect(container!.textContent).not.toContain('a-notes.pdf');
    await sendInB();
  });

  it('control: the conversation the draft created is the same one, so a pick made meanwhile joins it', async () => {
    const sendingA = deferred<Started>();
    await sendAboutA((input) => {
      input.onCreated?.('session-A');
      return sendingA.promise;
    });
    // The next message's document, picked while the first is on its way.
    await pick('a-next.pdf');
    await type(textarea(), 'Next message');
    await act(async () => sendingA.resolve(started('session-A')));
    await followPanes();
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-A&course=stage-1',
    );
    expect(mocks.store.sessionId).toBe('session-A');
    await act(async () =>
      uploads.get('a-next.pdf')!.resolve(storedMaterial('A-next', 'a-next.pdf')),
    );
    expect(container!.textContent).toContain('a-next.pdf');
    expect(composerText(textarea())).toBe('Next message');
    expect(container!.textContent).not.toContain('a-notes.pdf');
  });

  it.each(['steer', 'queued'])(
    'drops only the accepted retry after a lost reply (%s)',
    async (delivery) => {
      mocks.searchParams = new URLSearchParams('session=session-S&course=stage-1');
      mocks.store.sessionId = 'session-S';
      if (delivery === 'steer') mocks.store.status = 'running';
      await render();
      await pick('notes.pdf');
      await act(async () => uploads.get('notes.pdf')!.resolve(storedMaterial('doc', 'notes.pdf')));
      await type(textarea(), 'Read this');
      await act(async () => {
        textarea().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        );
      });
      const event = (id: number, clientRequestId: string) => ({
        id,
        ts: id,
        attempt: 0,
        type: 'user_message',
        data: {
          text: 'Read this',
          delivery,
          clientRequestId,
          materials: [{ materialId: 'doc', originalName: 'notes.pdf' }],
        },
      });
      const other = event(1, 'other');
      const accepted = event(2, messageBodies[0].key!);
      const replay = async (...events: ReturnType<typeof event>[]) => {
        mocks.store.chat = foldEvents(createInitialSessionState(), events).chat;
        await render();
      };
      await replay(other);
      await act(async () => messageAnswers[0].reject(new Error('connection lost')));
      await act(async () => {
        await vi.waitFor(() => expect(messageAnswers).toHaveLength(2));
      });
      expect(messageBodies[1]).toEqual(messageBodies[0]);
      if (delivery === 'steer') await replay(other, accepted);
      await act(async () => messageAnswers[1].reject(new Error('connection lost')));
      if (delivery === 'queued') {
        expect(unsent()).toMatchObject([{ text: 'Read this' }]);
        await openB();
        expect(unsent()).toEqual([]);
        await act(async () =>
          (mocks.railProps!.onOpenSession as (id: string) => void)('session-S'),
        );
        await followPanes();
        expect(unsent()).toMatchObject([{ text: 'Read this' }]);
        await replay(other, accepted);
      }
      expect(unsent()).toEqual([]);
      expect(mocks.transcript.filter((node) => node.kind === 'user')).toMatchObject([
        { text: 'Read this' },
        { text: 'Read this', materials: [{ materialId: 'doc', name: 'notes.pdf' }] },
      ]);
    },
  );

  it('a message to an existing conversation that fails late never refills B', async () => {
    mocks.searchParams = new URLSearchParams('session=session-S&course=stage-1');
    mocks.store.sessionId = 'session-S';
    await render();
    await type(textarea(), 'About S');
    await send();
    expect(messageBodies.map((call) => call.url)).toEqual(['/api/v1/sessions/session-S/send']);
    await openB();
    expect(stopButton()).toBeNull();
    await type(textarea(), 'Typing in B');

    await act(async () =>
      messageAnswers[0].resolve(runtimeRefusal(500, 'INTERNAL', 'send S failed')),
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(unsent()).toEqual([]);
    expect(composerText(textarea())).toBe('Typing in B');

    // Back in its own conversation it says so, and goes again under the same key.
    await act(async () => (mocks.railProps!.onOpenSession as (id: string) => void)('session-S'));
    await followPanes();
    expect(unsent()).toMatchObject([{ text: 'About S' }]);
    expect(composerText(textarea())).toBe('');
    await act(async () => retryUnsent());
    expect(messageBodies).toHaveLength(2);
    expect(messageBodies[1]).toEqual(messageBodies[0]);
    expect(messageBodies[0].key).toBeTruthy();
    expect(unsent()).toEqual([]);
  });

  it('a message that fails before the store has attached B never refills B', async () => {
    mocks.searchParams = new URLSearchParams('session=session-S&course=stage-1');
    mocks.store.sessionId = 'session-S';
    await render();
    await type(textarea(), 'About S');
    await send();
    expect(messageBodies.map((call) => call.url)).toEqual(['/api/v1/sessions/session-S/send']);
    // The pane moves to B at once; the store still holds S.
    mocks.attach.mockImplementation(() => {});
    await act(async () => (mocks.railProps!.onOpenSession as (id: string) => void)('session-B'));
    expect(mocks.store.sessionId).toBe('session-S');
    expect(stopButton()).toBeNull();

    await act(async () =>
      messageAnswers[0].resolve(runtimeRefusal(500, 'INTERNAL', 'send S failed')),
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(composerText(textarea())).toBe('');

    // Now the store attaches B: still nothing of S's in its composer.
    mocks.store.sessionId = 'session-B';
    await render();
    expect(composerText(textarea())).toBe('');
  });

  it('a released composer does not send until the store has attached B', async () => {
    mocks.searchParams = new URLSearchParams('session=session-S&course=stage-1');
    mocks.store.sessionId = 'session-S';
    await render();
    await type(textarea(), 'About S');
    await send();
    // The pane moves to B at once; the store still holds S.
    mocks.attach.mockImplementation(() => {});
    await act(async () => (mocks.railProps!.onOpenSession as (id: string) => void)('session-B'));
    expect(mocks.store.sessionId).toBe('session-S');

    await type(textarea(), 'For B');
    expect(sendButton()!.disabled).toBe(true);
    await send();
    await act(async () => {
      textarea().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(messageBodies.map((call) => call.url)).toEqual(['/api/v1/sessions/session-S/send']);
    expect(composerText(textarea())).toBe('For B');

    // B attaches: the same draft now goes to B.
    mocks.store.sessionId = 'session-B';
    await render();
    expect(sendButton()!.disabled).toBe(false);
    await send();
    expect(messageBodies.map((call) => call.url)).toEqual([
      '/api/v1/sessions/session-S/send',
      '/api/v1/sessions/session-B/send',
    ]);
    expect(messageBodies.at(-1)!.body.text).toBe('For B');
  });

  it('restores each conversation’s unsent text, mentions and staged files', async () => {
    mocks.searchParams = new URLSearchParams('session=session-A&course=stage-1');
    mocks.store.sessionId = 'session-A';
    await render();
    await type(textarea(), 'Notes for A');
    await pick('ready.pdf');
    await act(async () => uploads.get('ready.pdf')!.resolve(storedMaterial('ready', 'ready.pdf')));
    await pick('late.pdf');
    await openB();
    expect(composerText(textarea())).toBe('');
    expect(container!.textContent).not.toContain('ready.pdf');
    expect(container!.textContent).not.toContain('late.pdf');
    await draftInB();
    await act(async () => uploads.get('late.pdf')!.resolve(storedMaterial('late', 'late.pdf')));
    expect(container!.textContent).not.toContain('late.pdf');

    await act(async () => (mocks.railProps!.onOpenSession as (id: string) => void)('session-A'));
    await followPanes();
    expect(composerText(textarea())).toBe('Notes for A');
    expect(container!.textContent).toContain('ready.pdf');
    expect(container!.textContent).toContain('late.pdf');
    expect(container!.textContent).not.toContain('b-notes.pdf');

    await openB();
    expect(composerText(textarea())).toBe(B_DRAFT);
    await sendInB();
  });

  it("a late upload is kept in the library but never joins B's attachments", async () => {
    await render();
    await talkAboutCourse();
    await pick('a-upload.pdf');
    expect(uploads.has('a-upload.pdf')).toBe(true);
    await openB();
    // Its spinner went with the conversation it was picked in, and does not
    // hold B's send back.
    expect(container!.textContent).not.toContain('a-upload.pdf');
    await draftInB();

    await act(async () =>
      uploads.get('a-upload.pdf')!.resolve(storedMaterial('A-up', 'a-upload.pdf')),
    );
    expect(container!.textContent).not.toContain('a-upload.pdf');
    expect(container!.textContent).toContain('b-notes.pdf');
    expect(composerText(textarea())).toBe(B_DRAFT);
    await sendInB();
  });
  describe('a new chat asked for on the draft whose first message is on its way', () => {
    const newChat = () => act(async () => (mocks.railProps!.onNewSession as () => void)());

    it.each(['new chat', 'hand-over'])('releases a pending preview on %s', async (reset) => {
      const revoke = vi.fn();
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = () => 'blob:old';
          static revokeObjectURL = revoke;
        },
      );
      await render();
      await talkAboutCourse();
      await pick('old.png');
      expect(uploads.has('old.png')).toBe(true);
      expect(revoke).not.toHaveBeenCalled();
      if (reset === 'new chat') await newChat();
      else await chatWith('B');
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:old');
      await act(async () => uploads.get('old.png')!.resolve(storedMaterial('old', 'old.png')));
      expect(container!.textContent).not.toContain('old.png');
      if (reset === 'hand-over') expect(container!.textContent).toContain('B.pdf');
    });

    it('clears unsent text and staged files even when the draft key is reused', async () => {
      await render();
      await talkAboutCourse();
      await type(textarea(), 'Old draft');
      await pick('old.pdf');
      await act(async () => uploads.get('old.pdf')!.resolve(storedMaterial('old', 'old.pdf')));
      await newChat();
      expect(composerText(textarea())).toBe('');
      expect(container!.textContent).not.toContain('old.pdf');
    });

    it('a late creation stays in the rail and leaves the new chat alone', async () => {
      const sendingA = deferred<Started>();
      await sendAboutA(() => sendingA.promise);
      await newChat();
      expect(stopButton()).toBeNull();
      expect(container!.textContent).not.toContain('a-notes.pdf');
      await type(textarea(), 'A new chat');
      mocks.routerPush.mockClear();
      mocks.routerReplace.mockClear();

      await act(async () => sendingA.resolve(started('session-A')));
      await followPanes();
      expect(attachedTo('session-A')).toBe(false);
      expect(composerText(textarea())).toBe('A new chat');
      expect(stopButton()).toBeNull();
    });

    it('a late failure is reported but never refills the new chat', async () => {
      const sendingA = deferred<Started>();
      await sendAboutA(() => sendingA.promise);
      await newChat();
      await type(textarea(), 'A new chat');

      await act(async () => sendingA.reject(new Error('send A failed')));
      expect(mocks.toastError).not.toHaveBeenCalled();
      // Not seen yet: shown here, and gone with the next new chat.
      expect(unsent()).toMatchObject([{ text: 'About A' }]);
      expect(composerText(textarea())).toBe('A new chat');
      expect(container!.textContent).not.toContain('a-notes.pdf');
      await newChat();
      expect(unsent()).toEqual([]);
    });
  });

  it('a failed first message goes as a new command once another one started the chat', async () => {
    mocks.startFirstMessage.mockRejectedValueOnce(new Error('no answer'));
    mocks.startFirstMessage.mockImplementationOnce(
      async (input: { onCreated?: (id: string) => void }) => {
        input.onCreated?.('session-new');
        return { sessionId: 'session-new', elementRefsAccepted: true };
      },
    );
    await render();
    await talkAboutCourse();
    await type(textarea(), 'First');
    await send();
    expect(unsent()).toMatchObject([{ text: 'First' }]);
    await type(textarea(), 'Second');
    await send();
    mocks.store.sessionId = 'session-new';
    await followPanes();
    expect(unsent()).toMatchObject([{ text: 'First' }]);

    await act(async () => retryUnsent());
    expect(messageBodies.map((call) => call.url)).toEqual(['/api/v1/sessions/session-new/send']);
    expect(messageBodies[0].key).toBeTruthy();
    // The first key is taken by a request to start a conversation.
    expect(messageBodies[0].key).not.toBe(mocks.startFirstMessage.mock.calls[0][0].command.key);
  });

  it('a failed upload stays with the conversation it was picked in', async () => {
    await render();
    await talkAboutCourse();
    await pick('a-broken.pdf');
    await act(async () =>
      uploads.get('a-broken.pdf')!.reject(new RuntimeApiError(400, 'REFUSED', 'nope')),
    );
    expect(container!.textContent).toContain('a-broken.pdf');
    await openB();
    expect(container!.textContent).not.toContain('a-broken.pdf');
  });

  it('a stop still on its way never holds the next conversation', async () => {
    mocks.searchParams = new URLSearchParams('session=session-S&course=stage-1');
    mocks.store.sessionId = 'session-S';
    mocks.store.status = 'running';
    await render();
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="workbench-stop"]')!.click(),
    );
    expect(fetchCalls.some((call) => call.url === '/api/v1/sessions/session-S/cancel')).toBe(true);
    expect(stopButton()!.hasAttribute('disabled')).toBe(true);

    // B is running too: its STOP is its own, pressable at once.
    await openB();
    expect(stopButton()!.hasAttribute('disabled')).toBe(false);

    await act(async () => cancelAnswers[0].resolve(sessionReceipt('session-S')));
    expect(stopButton()!.hasAttribute('disabled')).toBe(false);
    expect(stopButton()!.getAttribute('data-stopping')).toBeNull();
  });
});

/**
 * "Edit with AI" on a browsed course opens an empty conversation whose
 * composer already names the course, as an `@` pick would. That mention is
 * the conversation's whole binding to the course.
 */
describe('an empty conversation opened for a course', () => {
  const textarea = () => container!.querySelector<HTMLElement>(COMPOSER_INPUT)!;
  const sendButton = () =>
    container!.querySelector<HTMLButtonElement>('[data-testid="workbench-send"]');
  const send = () => act(async () => sendButton()!.click());
  const talkAboutCourse = () =>
    act(async () => (mocks.classroomProps!.onTalkAboutCourse as () => void)());
  const sentWith = () => mocks.startFirstMessage.mock.calls.at(-1)![0] as Record<string, unknown>;

  beforeEach(() => {
    serve();
    mocks.courses = {
      ...mocks.courses!,
      classrooms: [classroom('stage-1'), classroom('stage-2')],
    };
  });

  it('starts with the course as a mention, the caret after it', async () => {
    await render();
    await talkAboutCourse();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    expect(composerText(textarea())).toBe('@stage-1 name ');
    expect(document.activeElement?.closest(COMPOSER_INPUT)).not.toBeNull();
    // Only words of the user's own can be sent.
    expect(sendButton()!.disabled).toBe(true);
  });

  it('keeps the phone exit callback stable across shell rerenders', async () => {
    await render();
    const before = mocks.classroomProps!.onMobileExit;
    // Opening a draft beside the course rerenders the whole shell controller.
    await talkAboutCourse();

    expect(typeof before).toBe('function');
    expect(mocks.classroomProps!.onMobileExit).toBe(before);
  });

  it('sent with the mention: a conversation about that course', async () => {
    await render();
    await talkAboutCourse();
    await act(async () => {
      appendComposerText(textarea(), 'make page 2 simpler');
    });
    await send();

    expect(sentWith()).toMatchObject({
      text: '@stage-1 name make page 2 simpler',
      courseId: 'stage-1',
      courseRefs: [expect.objectContaining({ stageId: 'stage-1' })],
    });
  });

  it('with the mention removed: an ordinary new conversation, nothing bound', async () => {
    await render();
    await talkAboutCourse();
    await type(textarea(), 'a lesson about tides');
    await send();

    const sent = sentWith();
    expect(sent.text).toBe('a lesson about tides');
    expect(sent).not.toHaveProperty('courseId');
    expect(sent.courseRefs).toEqual([]);
  });

  it.each([true, false])(
    'keeps a refused first message with its courses (returned before failure: %s)',
    async (returned) => {
      const pending = deferred<never>();
      mocks.startFirstMessage.mockImplementationOnce(() => pending.promise);
      localStorage.setItem(
        COURSE_TABS_STORAGE_KEY,
        JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-1' }),
      );
      const open = async (id: string) => {
        await act(async () =>
          (
            mocks.classroomProps!.browser as { onActivateCourse: (id: string) => void }
          ).onActivateCourse(id),
        );
        await act(async () => {});
      };
      await render();
      await talkAboutCourse();
      await act(async () => appendComposerText(textarea(), 'compare with '));
      const click = (id: string) =>
        act(async () =>
          container!.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click(),
        );
      await click('workbench-mention-button');
      await click('workbench-course-option-stage-2');
      await send();
      const { text, courseId, courseRefs } = sentWith();
      expect(courseRefs).toHaveLength(2);
      await open('stage-2');
      await type(textarea(), 'Other draft');
      if (returned) await open('stage-1');
      await act(async () => pending.reject(new Error('send failed')));
      if (!returned) {
        expect(composerText(textarea())).toBe('Other draft');
        expect(unsent()).toEqual([]);
        await open('stage-1');
      }
      expect(unsent()).toMatchObject([{ text }]);
      await act(async () => retryUnsent());
      expect(mocks.startFirstMessage).toHaveBeenCalledTimes(2);
      expect(sentWith()).toMatchObject({ text, courseId, courseRefs });
    },
  );

  it('switching course tabs before typing names the new course instead', async () => {
    localStorage.setItem(
      COURSE_TABS_STORAGE_KEY,
      JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-1' }),
    );
    await render();
    await talkAboutCourse();
    expect(composerText(textarea())).toBe('@stage-1 name ');

    await act(async () =>
      (
        mocks.classroomProps!.browser as { onActivateCourse: (id: string) => void }
      ).onActivateCourse('stage-2'),
    );
    await act(async () => {});
    expect(composerText(textarea())).toBe('@stage-2 name ');

    // Each course draft keeps its own text and mention.
    await act(async () => {
      appendComposerText(textarea(), 'compare');
    });
    await act(async () =>
      (
        mocks.classroomProps!.browser as { onActivateCourse: (id: string) => void }
      ).onActivateCourse('stage-1'),
    );
    await act(async () => {});
    expect(composerText(textarea())).toBe('@stage-1 name ');
    await act(async () =>
      (
        mocks.classroomProps!.browser as { onActivateCourse: (id: string) => void }
      ).onActivateCourse('stage-2'),
    );
    expect(composerText(textarea())).toBe('@stage-2 name compare');
    await send();
    expect(sentWith()).toMatchObject({ courseId: 'stage-2' });
  });

  it('New chat names no course', async () => {
    await render();
    await act(async () => (mocks.railProps!.onNewSession as () => void)());
    expect(composerText(textarea())).toBe('');
  });

  it('keeps composer input mounted and focused when a draft promotes to a session', async () => {
    mocks.startFirstMessage.mockImplementationOnce(
      async (input: { onCreated?: (id: string) => void }) => {
        input.onCreated?.('session-new');
        return {
          sessionId: 'session-new',
          elementRefsAccepted: true,
        };
      },
    );
    await render();
    await talkAboutCourse();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await act(async () => {
      appendComposerText(textarea(), 'make page 2 simpler');
    });
    const inputBefore = textarea();
    expect(document.activeElement?.closest(COMPOSER_INPUT)).toBe(inputBefore);

    await send();

    expect(textarea()).toBe(inputBefore);
    expect(document.activeElement?.closest(COMPOSER_INPUT)).toBe(inputBefore);
  });
});

describe('fix with agent while the classroom is full screen', () => {
  const chatPane = () => container!.querySelector('[data-testid="workspace-chat-pane"]');
  const fixWithAgent = (prefill: string) =>
    act(async () =>
      (
        mocks.classroomProps!.onAgentFix as (request: { courseId: string; prefill: string }) => void
      )({ courseId: 'stage-1', prefill }),
    );

  beforeEach(() => {
    serve();
    mocks.store.playbackOn = true;
    // The real store re-renders the shell; this one is read on its next render.
    mocks.setPlaybackOn.mockReset();
    mocks.setPlaybackOn.mockImplementation((on: boolean) => {
      mocks.store.playbackOn = on;
    });
  });

  afterEach(() => {
    mocks.store.playbackOn = false;
    mocks.setPlaybackOn.mockReset();
  });

  it('ends full screen, so the conversation it opens is on screen, pre-filled and unsent', async () => {
    await render();
    expect(mocks.classroomProps!.fullscreen).toBe(true);

    await fixWithAgent('Please fix page 3.');
    await act(async () => {});

    // Exactly the pane's own "exit full screen": the classroom stays mounted.
    expect(mocks.setPlaybackOn).toHaveBeenCalledWith(false);
    expect(mocks.classroomProps!.fullscreen).toBe(false);
    expect(mocks.classroomMounts).toBe(1);
    expect(chatPane()).not.toBeNull();
    expect(chatPane()!.getAttribute('aria-hidden')).toBeNull();
    expect(composerText(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!)).toBe(
      '@stage-1 name Please fix page 3.',
    );
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });
});

describe('fix with agent while the editor has a pending save', () => {
  const fixWithAgent = (prefill: string) =>
    act(async () =>
      (
        mocks.classroomProps!.onAgentFix as (request: { courseId: string; prefill: string }) => void
      )({ courseId: 'stage-1', prefill }),
    );

  beforeEach(() => {
    serve();
  });

  it('opens the conversation only once the save has settled', async () => {
    await render();
    const settled = deferred<void>();
    mocks.settlePendingStageSave.mockReturnValue(settled.promise);

    await fixWithAgent('Please fix page 3.');
    await act(async () => {});

    // The save is still on its way: nothing has been opened or pre-filled.
    expect(mocks.settlePendingStageSave).toHaveBeenCalledTimes(1);
    const input = container!.querySelector<HTMLElement>(COMPOSER_INPUT);
    expect(input ? composerText(input) : '').not.toContain('Please fix page 3.');

    await act(async () => {
      settled.resolve();
    });
    await act(async () => {});

    expect(composerText(container!.querySelector<HTMLElement>(COMPOSER_INPUT)!)).toBe(
      '@stage-1 name Please fix page 3.',
    );
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('drops the hand-off when the workspace moved on while the save settled', async () => {
    await render();
    const settled = deferred<void>();
    mocks.settlePendingStageSave.mockReturnValue(settled.promise);

    await fixWithAgent('Please fix page 3.');
    // The teacher opens My courses before the save settles.
    await act(async () => (mocks.railProps!.onOpenView as (view: string) => void)('courses'));
    await act(async () => {
      settled.resolve();
    });
    await act(async () => {});

    // Nothing was opened and nothing was pre-filled.
    const input = container!.querySelector<HTMLElement>(COMPOSER_INPUT);
    expect(input ? composerText(input) : '').not.toContain('Please fix page 3.');
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('drops the hand-off when the shell unmounted while the save settled', async () => {
    // A conversation beside the course: starting a new one navigates.
    mocks.searchParams = new URLSearchParams('course=stage-1&session=session-1');
    await render();
    expect(mocks.classroomProps).not.toBeNull();
    const settled = deferred<void>();
    mocks.settlePendingStageSave.mockReturnValue(settled.promise);

    await fixWithAgent('Please fix page 3.');
    await act(async () => root?.unmount());
    root = null;
    const pushesBefore = mocks.routerPush.mock.calls.length;
    await act(async () => {
      settled.resolve();
    });
    await act(async () => {});

    // No navigation happened after the shell was gone.
    expect(mocks.routerPush.mock.calls.length).toBe(pushesBefore);
  });
});

describe('fix with agent: standalone classroom arrival while course is generating', () => {
  afterEach(() => {
    dropStagedAgentFix();
    mocks.stageStore = { isOwner: true, courseGenerating: false };
  });

  it('holds the staged request until courseGenerating clears, then applies it', async () => {
    // Simulate: access is owner, but the run-course read hasn't finished yet.
    mocks.stageStore = { isOwner: true, courseGenerating: true };
    stageAgentFixForWorkspace({ courseId: 'stage-1', prefill: 'Fix page 3.' }, Date.now());
    serve();
    await render();
    await act(async () => {});

    // The request must still be in sessionStorage: not consumed yet.
    expect(peekStagedAgentFix()).not.toBeNull();
    // Composer must be empty.
    const input = container!.querySelector<HTMLElement>(COMPOSER_INPUT);
    expect(input ? composerText(input) : '').not.toContain('Fix page 3.');

    // Run finishes: courseGenerating → false. Shell re-renders and re-runs the effect.
    await act(async () => {
      mocks.stageStore = { isOwner: true, courseGenerating: false };
    });
    await render();
    await act(async () => {});

    // Now the request is consumed and the prefill appears in the composer.
    expect(peekStagedAgentFix()).toBeNull();
    const inputAfter = container!.querySelector<HTMLElement>(COMPOSER_INPUT);
    expect(inputAfter ? composerText(inputAfter) : '').toContain('Fix page 3.');
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('drops the staged request when the viewer is not the owner', async () => {
    mocks.courses = {
      classrooms: [],
      folders: [],
      state: 'ready',
      reload: vi.fn(() => Promise.resolve()),
      importInput: null,
      moveCourse: vi.fn(),
      deleteCourse: vi.fn(),
    };
    stageAgentFixForWorkspace({ courseId: 'stage-1', prefill: 'Fix page 3.' }, Date.now());
    serve();
    await render();
    await act(async () => {});

    // No owner in the course list, and the stage-meta probe answers
    // `isOwner: false` → access 'viewer': the request is dropped, not kept.
    expect(peekStagedAgentFix()).toBeNull();
    const input = container!.querySelector<HTMLElement>(COMPOSER_INPUT);
    expect(input ? composerText(input) : '').not.toContain('Fix page 3.');
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });
});
