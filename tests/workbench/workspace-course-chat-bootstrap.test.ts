// @vitest-environment jsdom
/**
 * Opening a course: what the middle column gets, and what is NOT created.
 *
 * This used to POST a session on arrival. Open a course, close the chat, open the
 * course again — three empty conversations in the rail, each named after the
 * classroom. Nothing is minted here now: a conversation in the URL stays beside
 * the course; a course opened by browsing is shown alone, the chat column folded,
 * with "Edit with AI" offering an empty conversation whose first message creates
 * the session. No other conversation is carried over to it.
 */

import { act, createElement, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatNode } from '@/lib/workbench/session-store';

interface MockSessionRow {
  readonly id: string;
  readonly stageId: string;
  readonly updatedAt: number;
  readonly createdAt?: number;
  readonly title?: string | null;
  readonly prompt?: string;
  readonly status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly existingCourse?: boolean;
}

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
  searchProps: null as Record<string, unknown> | null,
  railCollapsedSeen: [] as unknown[],
  homeProps: null as Record<string, unknown> | null,
  libraryProps: null as Record<string, unknown> | null,
  ownerRuns: { runs: [] as readonly unknown[], forget: () => {} },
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
    existingCourse: false as boolean | null,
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
  paneTabs: new Map<string, Record<string, unknown>>(),
  loadedStage: null as { id: string; name: string } | null,
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [mocks.searchParams, vi.fn()],
}));
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/lib/hooks/use-home-discovery', () => ({
  useHomeDiscovery: () => mocks.courses,
}));
vi.mock('@/lib/workbench/session-store', () => {
  const state = () => ({
    ...mocks.store,
    attach: mocks.attach,
    detach: mocks.detach,
    setPanelOpen: mocks.setPanelOpen,
    setPlaybackOn: mocks.setPlaybackOn,
    setSessionTitle: mocks.setSessionTitle,
  });
  return {
    sessionBuildsCourse: () => false,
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
    selector({ isOwner: true, stage: mocks.loadedStage }),
  settlePendingStageSave: () => Promise.resolve(),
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
// The owner's generation runs (the rail's generating courses) are a separate
// stream with nothing to say about the session and pane wiring under test.
vi.mock('@/lib/generation-run-client/use-owner-runs', () => ({
  useOwnerRuns: () => mocks.ownerRuns,
}));
// The settings dialog (owned by the shell) has its own tests.
vi.mock('@/components/settings', () => ({ SettingsDialog: () => null }));
vi.mock('@/components/workbench/workspace/WorkspaceRail', () => ({
  WorkspaceRail: (props: Record<string, unknown>) => {
    mocks.railProps = props;
    mocks.railCollapsedSeen.push(props.collapsed);
    return null;
  },
}));
vi.mock('@/components/workbench/workspace/WorkspaceHome', () => ({
  WorkspaceHome: (props: Record<string, unknown>) => {
    mocks.homeProps = props;
    return null;
  },
}));
vi.mock('@/components/workbench/workspace/WorkspaceChatPane', () => ({
  WorkspaceChatPane: (props: Record<string, unknown>) => {
    mocks.chatPaneProps = props;
    return createElement('div', { 'data-testid': 'chat-pane' });
  },
}));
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
vi.mock('@/components/workbench/workspace/PaneTab', () => ({
  PaneTab: (props: { testId: string }) => {
    mocks.paneTabs.set(props.testId, props as unknown as Record<string, unknown>);
    return null;
  },
}));
// The preview tab renders the real course tab strip, which keeps its active
// tab in view; jsdom has no layout to scroll.
Element.prototype.scrollIntoView ??= function scrollIntoView() {};
// The palette itself is tested on its own; the shell owns its shortcut and wiring.
vi.mock('@/components/workbench/workspace/WorkspaceSearchPalette', async (importActual) => {
  const actual =
    await importActual<typeof import('@/components/workbench/workspace/WorkspaceSearchPalette')>();
  return {
    ...actual,
    WorkspaceSearchPalette: (props: Record<string, unknown>) => {
      mocks.searchProps = props;
      return createElement('div', { 'data-testid': 'workspace-search' });
    },
  };
});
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

import { WorkbenchShellExtensionsProvider } from '@/lib/workbench/shell-extensions';
import { WorkspaceShell } from '@/components/workbench/workspace/WorkspaceShell';
import { useWorkbenchStream } from '@/lib/workbench/use-workbench-session';
import {
  CHAT_COLLAPSED_STORAGE_KEY,
  CLASSROOM_COLLAPSED_STORAGE_KEY,
  NAV_COLLAPSED_STORAGE_KEY,
} from '@/lib/workbench/workspace-panes';
import { COURSE_TABS_STORAGE_KEY } from '@/lib/workbench/workspace-course-tabs';
import {
  LAST_WORKSPACE_SESSION_STORAGE_KEY,
  readLastWorkspaceSessionId,
} from '@/lib/workbench/workspace-session-memory';
import { isSnapshotRead, scenesBody, snapshotBody } from '../helpers/course-notifications';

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

/** The classroom header's "Edit with AI" on a browsed course. */
const talkAboutCourse = async () => {
  const talk = mocks.classroomProps?.onTalkAboutCourse as (() => void) | undefined;
  expect(talk, 'a browsed course offers a conversation about it').toBeTypeOf('function');
  await act(async () => talk!());
};

/** The draft-conversation capability the shell hands its chat pane, if any. */
const draft = () =>
  mocks.chatPaneProps?.draftConversation as {
    ownerKey: string;
    start: (message: {
      text: string;
      materials: readonly unknown[];
      elementRefs: readonly unknown[];
      courseRefs: readonly unknown[];
      boundCourseId?: string;
    }) => Promise<unknown>;
    course?: { stageId: string; title: string };
  } | null;

beforeEach(() => {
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
  mocks.paneTabs.clear();
  mocks.loadedStage = null;
  mocks.chatPaneProps = null;
  mocks.railProps = null;
  mocks.coursesPageProps = null;
  mocks.searchProps = null;
  mocks.railCollapsedSeen = [];
  mocks.homeProps = null;
  mocks.libraryProps = null;
  mocks.ownerRuns = { runs: [], forget: () => {} };
  mocks.searchParams = new URLSearchParams('course=stage-1');
  mocks.sessionRows = [];
  mocks.sessionListState = 'ready';
  mocks.ownerOptions = null;
  mocks.ownerClient = null;
  mocks.unconfirmedSessionTitles.clear();
  mocks.store.chat = [];
  mocks.store.pages = {};
  mocks.store.sessionId = null;
  mocks.store.stageId = null;
  mocks.store.existingCourse = false;
  mocks.store.status = 'succeeded';
  mocks.store.sessionTitle = null;
  mocks.store.sessionPrompt = null;
  mocks.store.stageLinkStageIds = [];
  mocks.store.replayedStageLinkCount = 0;
  mocks.store.touchedStageIds = [];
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

describe('a remembered workspace entry', () => {
  it('forgets a missing session and replaces it with the workspace home', async () => {
    mocks.searchParams = new URLSearchParams('session=session-stale');
    localStorage.setItem(LAST_WORKSPACE_SESSION_STORAGE_KEY, 'session-stale');

    await render();

    expect(mocks.routerReplace).toHaveBeenCalledWith('/workspace');
    expect(readLastWorkspaceSessionId()).toBeNull();
  });

  it('does not treat an unremembered deep link as a stale resume', async () => {
    mocks.searchParams = new URLSearchParams('session=session-shared');

    await render();

    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });
});

describe('a course opened without a conversation', () => {
  it('creates NOTHING on arrival, however many times the course is opened', async () => {
    await render();
    mocks.searchParams = new URLSearchParams();
    await render();
    mocks.searchParams = new URLSearchParams('course=stage-1');
    await render();
    await act(async () => {});

    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
    // …and no session-creating request went out behind its back either.
    expect(fetch).not.toHaveBeenCalledWith(
      '/api/v1/sessions',
      expect.objectContaining({ method: 'POST' }),
    );
    // The classroom is never taken off screen for any of it.
    expect(container?.querySelector('[data-testid="classroom-pane"]')).not.toBeNull();
  });

  it('shows a browsed course alone: no conversation carried over, none minted', async () => {
    mocks.sessionRows = [
      { id: 'session-old', stageId: 'stage-9', updatedAt: 1 },
      { id: 'session-recent', stageId: 'stage-2', updatedAt: 9 },
    ];

    await render();

    // The most recent conversation is about another course: putting it beside
    // this one would read as that conversation editing it.
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(container?.querySelector('[data-testid="chat-pane"]')).toBeNull();
    expect(mocks.classroomProps?.hidden).toBe(false);
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeTypeOf('function');
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
    // A view state of this open: the remembered fold is not written.
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it('offers an empty conversation about the course from "Edit with AI"', async () => {
    mocks.sessionRows = [{ id: 'session-recent', stageId: 'stage-2', updatedAt: 9 }];
    await render();

    await talkAboutCourse();

    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(container?.querySelector('[data-testid="chat-pane"]')).not.toBeNull();
    expect(mocks.chatPaneProps?.hidden).toBe(false);
    expect(draft()).toMatchObject({
      ownerKey: 'draft:stage-1',
      course: { stageId: 'stage-1', title: 'stage-1 name' },
    });
    // Once the conversation is there, the header's offer goes away.
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeUndefined();
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('does not offer it for a course the viewer cannot change', async () => {
    mocks.courses = {
      ...mocks.courses!,
      classrooms: [{ ...classroom('stage-1'), isOwner: false }],
    };
    await render();
    expect(mocks.classroomProps?.readOnly).toBe(true);
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeUndefined();
  });

  it('creates the session from the first message, then attaches it', async () => {
    await render();
    await talkAboutCourse();
    const courseRef = { kind: 'course', stageId: 'stage-1', title: '光的折射' };

    await act(async () => {
      await draft()!.start({
        text: '把第三页换个例子',
        materials: [],
        elementRefs: [],
        courseRefs: [courseRef],
        // The composer's opening mention of the course, still in the message.
        boundCourseId: 'stage-1',
      });
    });

    expect(mocks.startFirstMessage).toHaveBeenCalledWith({
      courseId: 'stage-1',
      text: '把第三页换个例子',
      materials: [],
      elementRefs: [],
      courseRefs: [courseRef],
    });
    expect(mocks.routerReplace).toHaveBeenCalledWith(
      '/workspace?session=session-new&course=stage-1',
    );
    // The rail has to show the conversation that just came into being.
    expect(mocks.requestFullFetch).toHaveBeenCalled();
  });

  it('does not wait for the session list: a browsed course needs none of it', async () => {
    mocks.sessionListState = 'loading';

    await render();

    expect(draft() ?? null).toBeNull();
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeTypeOf('function');
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('never passes conversation lifecycle state into the classroom pane', async () => {
    await render();
    expect(mocks.classroomProps).not.toHaveProperty('agentSessionId');

    mocks.searchParams = new URLSearchParams('session=session-new&course=stage-1');
    mocks.store.sessionId = 'session-new';
    mocks.store.stageId = 'stage-1';
    mocks.store.status = 'running';
    await render();

    // Session status used to flip a ClassroomSurface load dependency here,
    // clearing the media store and whiteboard history for an unchanged course.
    expect(mocks.classroomProps).not.toHaveProperty('agentSessionId');
  });

  it('leaves an already attached conversation alone, and its read path with it', async () => {
    mocks.searchParams = new URLSearchParams('session=session-a&course=stage-1');
    mocks.store.sessionId = 'session-a';
    mocks.store.stageId = 'stage-1';
    mocks.store.status = 'running';
    mocks.sessionRows = [
      { id: 'session-a', stageId: 'stage-1', updatedAt: 10, status: 'running' },
      { id: 'session-recent', stageId: 'stage-2', updatedAt: 9 },
    ];

    await render();

    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
    expect(draft() ?? null).toBeNull();
    // The classroom receives course data/navigation only. A running chat is
    // not a classroom mode and cannot alter its load lifecycle.
    expect(mocks.classroomProps).not.toHaveProperty('agentSessionId');
  });

  it('survives a StrictMode double-invoke without creating anything', async () => {
    await render(createElement(StrictMode, null, createElement(WorkspaceShell)));
    await act(async () => {});

    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('never navigates on its own — a list refresh changes nothing', async () => {
    mocks.sessionRows = [{ id: 'session-recent', stageId: 'stage-2', updatedAt: 9 }];
    await render();
    await act(async () =>
      mocks.ownerOptions?.onSessions([{ id: 'session-recent', stageId: 'stage-2', updatedAt: 10 }]),
    );

    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });
});

/**
 * Browsing to a course versus opening it from a conversation. With conversation
 * A open, opening an unrelated course B from My courses used to keep A beside B,
 * which read as A editing B.
 */
describe('a course opened by browsing', () => {
  const twoCourses = () => {
    mocks.courses = { ...mocks.courses!, classrooms: [classroom('stage-1'), classroom('stage-2')] };
  };
  /** Conversation A open, beside course stage-1 it was started from. */
  const withConversationA = async () => {
    twoCourses();
    mocks.searchParams = new URLSearchParams('session=session-a&course=stage-1');
    mocks.store.sessionId = 'session-a';
    mocks.sessionRows = [{ id: 'session-a', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    await act(async () => {});
  };
  /** The URL lands and the store detaches, as the navigation would do. */
  const land = async (query: string) => {
    mocks.searchParams = new URLSearchParams(query);
    mocks.store.sessionId = new URLSearchParams(query).get('session');
    await render();
    await act(async () => {});
  };

  it('from My courses: leaves the conversation in the rail and shows the course alone', async () => {
    await withConversationA();
    const page = await openMyCourses();
    await act(async () => (page.onOpenCourse as (id: string) => void)('stage-2'));

    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?course=stage-2');
    await land('course=stage-2');
    expect(container?.querySelector('[data-testid="chat-pane"]')).toBeNull();
    expect(mocks.classroomProps?.hidden).toBe(false);
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeTypeOf('function');
    // The folded column's way back is there, and A is still a row of the rail.
    expect(mocks.paneTabs.has('workspace-chat-reopen')).toBe(true);
    expect((mocks.railProps?.sessions as { id: string }[]).map((row) => row.id)).toEqual([
      'session-a',
    ]);
    // A view state: the remembered fold is not touched.
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it('from the global search: the same', async () => {
    await withConversationA();
    await act(async () => (mocks.railProps!.onOpenSearch as () => void)());
    await act(async () => (mocks.searchProps!.onOpenCourse as (id: string) => void)('stage-2'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?course=stage-2');
  });

  it('from a conversation: the conversation stays beside the course', async () => {
    await withConversationA();
    const navigation = mocks.chatPaneProps?.navigation as { openCourse: (id: string) => void };
    await act(async () => navigation.openCourse('stage-2'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      '/workspace?session=session-a&course=stage-2',
    );
    await land('session=session-a&course=stage-2');
    expect(container?.querySelector('[data-testid="chat-pane"]')).not.toBeNull();
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeUndefined();
  });

  it('"Edit with AI" opens an empty conversation about the course, nothing created', async () => {
    await withConversationA();
    const page = await openMyCourses();
    await act(async () => (page.onOpenCourse as (id: string) => void)('stage-2'));
    await land('course=stage-2');
    mocks.routerPush.mockClear();

    await talkAboutCourse();

    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(draft()).toMatchObject({ ownerKey: 'draft:stage-2' });
    expect(mocks.chatPaneProps?.hidden).toBe(false);
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
  });

  it('the folded column’s own way back does the same', async () => {
    await render();
    await act(async () => (mocks.paneTabs.get('workspace-chat-reopen')!.onClick as () => void)());

    expect(draft()).toMatchObject({ ownerKey: 'draft:stage-1' });
    expect(mocks.chatPaneProps?.hidden).toBe(false);
  });

  it('keeps a remembered chat fold as it was until the user unfolds', async () => {
    localStorage.setItem(CHAT_COLLAPSED_STORAGE_KEY, '1');
    await render();
    await act(async () => {});
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBe('1');

    await talkAboutCourse();
    // Asking for the conversation is the user unfolding the column.
    expect(mocks.chatPaneProps?.hidden).toBe(false);
  });

  it('Back and Forward restore what the history entry had beside the course', async () => {
    vi.mocked(window.history.pushState).mockImplementation((state, unused, next) => {
      History.prototype.pushState.call(window.history, state, unused, next);
      mocks.routerPush(String(next));
    });
    History.prototype.replaceState.call(window.history, null, '', '/workspace?course=stage-1');
    const travel = async (direction: 'back' | 'forward') => {
      await act(async () => {
        const popped = new Promise<void>((resolve) =>
          window.addEventListener('popstate', () => resolve(), { once: true }),
        );
        window.history[direction]();
        await popped;
      });
      await act(async () => {});
    };
    twoCourses();
    await render();
    const page = await openMyCourses();
    await act(async () => (page.onOpenCourse as (id: string) => void)('stage-2'));
    await talkAboutCourse();
    expect(draft()).toMatchObject({ ownerKey: 'draft:stage-2' });

    await travel('back');
    expect(mocks.classroomProps?.browser).toMatchObject({ activeCourseId: 'stage-1' });
    expect(container?.querySelector('[data-testid="chat-pane"]')).toBeNull();

    // The empty conversation was asked for on top of that entry, not part of it.
    await travel('forward');
    expect(mocks.classroomProps?.browser).toMatchObject({ activeCourseId: 'stage-2' });
    expect(container?.querySelector('[data-testid="chat-pane"]')).toBeNull();
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeTypeOf('function');
  });

  it('switching course tabs leaves the column as it is', async () => {
    twoCourses();
    localStorage.setItem(
      COURSE_TABS_STORAGE_KEY,
      JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-1' }),
    );
    await render();
    const browser = () =>
      mocks.classroomProps?.browser as { onActivateCourse: (id: string) => void };
    // Browsed: another tab is browsed too.
    await act(async () => browser().onActivateCourse('stage-2'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?course=stage-2');
    await land('course=stage-2');
    expect(container?.querySelector('[data-testid="chat-pane"]')).toBeNull();
  });

  it('switching course tabs keeps a conversation beside them', async () => {
    twoCourses();
    localStorage.setItem(
      COURSE_TABS_STORAGE_KEY,
      JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-2' }),
    );
    mocks.searchParams = new URLSearchParams('session=session-a&course=stage-2');
    mocks.store.sessionId = 'session-a';
    await render();
    const browser = mocks.classroomProps?.browser as { onActivateCourse: (id: string) => void };
    await act(async () => browser.onActivateCourse('stage-1'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      '/workspace?session=session-a&course=stage-1',
    );
  });
});

/**
 * A course NOT in the viewer's list — a `/workspace?course=` link somebody else
 * copied from their address bar — used to count as editable. Its access is
 * asked of the stage-meta sidecar now, as the standalone classroom page asks,
 * and it is read-only until the answer says otherwise.
 */
describe('a course that is not in the viewer’s list', () => {
  const answerStageMeta = (answer: () => Promise<Response>) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).startsWith('/api/stage-meta/')
          ? answer()
          : ({ ok: true, json: async () => [] } as unknown as Response),
      ),
    );
  };
  const meta = (isOwner: boolean) =>
    Response.json({ isOwner, isPublic: false, publishedAt: null, generationComplete: true });

  beforeEach(() => {
    mocks.searchParams = new URLSearchParams('course=stage-other');
  });

  it('is read-only, and says nothing, until its access is known', async () => {
    answerStageMeta(() => new Promise<Response>(() => {}));
    await render();

    expect(fetch).toHaveBeenCalledWith('/api/stage-meta/stage-other', expect.anything());
    expect(mocks.classroomProps).toMatchObject({ readOnly: true, readOnlyKnown: false });
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeUndefined();
  });

  it('sends someone else’s course to its classroom page, replacing the entry', async () => {
    answerStageMeta(async () => meta(false));
    await render();
    await act(async () => {});

    // The workbench is for the course's owner.
    expect(mocks.routerReplace).toHaveBeenCalledWith('/classroom/stage-other');
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it('uses the host classroom route only after the viewer check', async () => {
    answerStageMeta(async () => meta(false));
    await render(
      createElement(
        WorkbenchShellExtensionsProvider,
        {
          value: {
            classroomHref: (id) => `/studio/lesson/${encodeURIComponent(id)}?source=library`,
          },
        },
        createElement(WorkspaceShell),
      ),
    );
    expect(mocks.routerReplace).toHaveBeenCalledWith('/studio/lesson/stage-other?source=library');
    expect(mocks.routerReplace).not.toHaveBeenCalledWith('/classroom/stage-other');
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it('keeps a course that does not exist where it is, for the classroom’s not-found', async () => {
    answerStageMeta(async () => new Response('Not found', { status: 404 }));
    await render();
    await act(async () => {});

    expect(mocks.routerReplace).not.toHaveBeenCalledWith('/classroom/stage-other');
    expect(mocks.classroomProps).toMatchObject({ readOnly: true, readOnlyKnown: true });
  });

  it('keeps a course saved from Discover (in the list, not the viewer’s) in the workbench', async () => {
    mocks.courses = {
      ...mocks.courses!,
      classrooms: [{ ...classroom('stage-saved'), isOwner: false }],
    };
    mocks.searchParams = new URLSearchParams('course=stage-saved');
    await render();
    await act(async () => {});

    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.classroomProps).toMatchObject({ readOnly: true });
  });

  it('is read-only while someone else’s course is on its way out', async () => {
    answerStageMeta(async () => meta(false));
    await render();
    await act(async () => {});

    expect(mocks.classroomProps).toMatchObject({ readOnly: true, readOnlyKnown: true });
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeUndefined();
    // The folded column's strip opens an ordinary new conversation: no course named.
    await act(async () => (mocks.paneTabs.get('workspace-chat-reopen')!.onClick as () => void)());
    expect(draft()).not.toHaveProperty('course');
  });

  it('is editable when the server says it is the viewer’s', async () => {
    answerStageMeta(async () => meta(true));
    await render();
    await act(async () => {});

    expect(mocks.classroomProps).toMatchObject({ readOnly: false });
    expect(mocks.classroomProps?.onTalkAboutCourse).toBeTypeOf('function');
  });

  it('a course in the list is the list’s to answer: nothing is asked', async () => {
    answerStageMeta(async () => meta(false));
    mocks.searchParams = new URLSearchParams('course=stage-1');
    await render();
    await act(async () => {});

    expect(fetch).not.toHaveBeenCalledWith('/api/stage-meta/stage-1', expect.anything());
    expect(mocks.classroomProps).toMatchObject({ readOnly: false });
  });

  it('its tab is named by its document once it has loaded', async () => {
    answerStageMeta(async () => meta(false));
    mocks.loadedStage = { id: 'stage-other', name: 'Photosynthesis' };
    await render();
    await act(async () => {});

    expect(
      (mocks.classroomProps?.browser as { tabs: { id: string; name: string }[] }).tabs,
    ).toContainEqual({ id: 'stage-other', name: 'Photosynthesis' });
  });
});

/**
 * Starting a new conversation while a classroom is open.
 *
 * "New chat" used to be the same handler as the logo — back to the bare
 * workspace — so it closed the classroom pane as a side effect. The two columns
 * are independent: a new conversation is not a reason to put the course away.
 */
describe('a new conversation beside an open classroom', () => {
  const newConversation = async () => {
    const onNewSession = mocks.railProps?.onNewSession as () => void;
    expect(onNewSession, 'the rail must be handed a new-chat action').toBeTypeOf('function');
    await act(async () => onNewSession());
  };

  it('drops only the conversation from the URL, keeping the course', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();

    await newConversation();

    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?course=stage-1');
  });

  it('expands a collapsed conversation column', async () => {
    localStorage.setItem(CHAT_COLLAPSED_STORAGE_KEY, '1');
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    await act(async () => {});
    expect(mocks.chatPaneProps?.hidden).toBe(true);

    await newConversation();

    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBe('0');
    expect(mocks.chatPaneProps?.hidden).toBe(false);
    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?course=stage-1');
  });

  it('leaves the classroom pane exactly where it was', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    const before = mocks.classroomProps;

    await newConversation();
    // The URL landed and the store detached, as the navigation would do.
    mocks.searchParams = new URLSearchParams('course=stage-1');
    mocks.store.sessionId = null;
    await render();

    const after = mocks.classroomProps;
    expect(container?.querySelector('[data-testid="classroom-pane"]')).not.toBeNull();
    expect((after?.browser as { activeCourseId: string }).activeCourseId).toBe('stage-1');
    // No chat-derived prop exists that could restart the classroom load.
    expect(before).not.toHaveProperty('agentSessionId');
    expect(after).not.toHaveProperty('agentSessionId');
  });

  it('shows an empty composer instead of adopting the chat it just left', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();

    await newConversation();
    mocks.searchParams = new URLSearchParams('course=stage-1');
    mocks.store.sessionId = null;
    await render();
    await act(async () => {});

    // Without the explicit ask, the bootstrap would carry `session-1` straight
    // back in — it is the most recent one — and the button would read as broken.
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(draft()).not.toBeNull();
    // Still nothing created: the first message mints the session.
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalledWith(
      '/api/v1/sessions',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('selects the conversation immediately when the user opens it themselves', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    await newConversation();

    // Opening a chat from the rail is an explicit choice; the "new" ask is spent.
    const onOpenSession = mocks.railProps?.onOpenSession as (id: string) => void;
    await act(async () => onOpenSession('session-1'));
    mocks.searchParams = new URLSearchParams('course=stage-1');
    mocks.store.sessionId = null;
    await render();
    await act(async () => {});

    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?session=session-1&course=stage-1');
    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });
});

describe('conversation and classroom pane independence', () => {
  const browser = () =>
    mocks.classroomProps?.browser as {
      tabs: readonly { id: string }[];
      activeCourseId: string;
      onCloseCourse: (id: string) => void;
    };

  const openSession = async (sessionId: string) => {
    const onOpenSession = mocks.railProps?.onOpenSession as (id: string) => void;
    expect(onOpenSession).toBeTypeOf('function');
    await act(async () => onOpenSession(sessionId));
  };

  beforeEach(() => {
    mocks.courses = {
      ...mocks.courses!,
      classrooms: [classroom('stage-1'), classroom('stage-2')],
    };
    mocks.sessionRows = [
      { id: 'session-1', stageId: 'stage-1', updatedAt: 3 },
      { id: 'session-2', stageId: 'stage-2', updatedAt: 2 },
      { id: 'session-3', stageId: 'stage-1', updatedAt: 1 },
    ];
    localStorage.setItem(
      COURSE_TABS_STORAGE_KEY,
      JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-2' }),
    );
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-2');
    mocks.store.sessionId = 'session-1';
  });

  it('opens a chat by expanding its column while leaving the classroom mounted and unchanged', async () => {
    localStorage.setItem(CHAT_COLLAPSED_STORAGE_KEY, '1');
    await render();
    await act(async () => {});
    const mountCount = mocks.classroomMounts;
    expect(mocks.chatPaneProps?.hidden).toBe(true);
    expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
    expect(browser().activeCourseId).toBe('stage-2');

    await openSession('session-2');

    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBe('0');
    expect(mocks.chatPaneProps?.hidden).toBe(false);
    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?session=session-2&course=stage-2');
    expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
    expect(browser().activeCourseId).toBe('stage-2');

    mocks.searchParams = new URLSearchParams('session=session-2&course=stage-2');
    mocks.store.sessionId = 'session-2';
    await render();
    await act(async () => {});

    expect(mocks.classroomMounts).toBe(mountCount);
    expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
    expect(browser().activeCourseId).toBe('stage-2');
    expect(mocks.classroomProps).not.toHaveProperty('agentSessionId');
  });

  it('keeps one workspace tab set through three chats and restores it after remount', async () => {
    await render();
    await act(async () => {});

    for (const sessionId of ['session-2', 'session-3', 'session-1']) {
      mocks.routerPush.mockClear();
      await openSession(sessionId);
      expect(mocks.routerPush).toHaveBeenCalledWith(
        `/workspace?session=${sessionId}&course=stage-2`,
      );
      mocks.searchParams = new URLSearchParams(`session=${sessionId}&course=stage-2`);
      mocks.store.sessionId = sessionId;
      await render();
      await act(async () => {});
      expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
      expect(browser().activeCourseId).toBe('stage-2');
    }

    await act(async () => root?.unmount());
    root = null;
    mocks.classroomProps = null;
    await render();
    await act(async () => {});

    expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
    expect(browser().activeCourseId).toBe('stage-2');
  });

  it('closes course tabs without changing the session or conversation fold', async () => {
    localStorage.setItem(CHAT_COLLAPSED_STORAGE_KEY, '1');
    await render();
    await act(async () => {});

    await act(async () => browser().onCloseCourse('stage-2'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith(
      '/workspace?session=session-1&course=stage-1',
    );
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBe('1');

    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    await render();
    await act(async () => {});
    await act(async () => browser().onCloseCourse('stage-1'));

    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?session=session-1');
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBe('1');
    expect(JSON.parse(localStorage.getItem(COURSE_TABS_STORAGE_KEY)!)).toMatchObject({
      courseIds: [],
      activeCourseId: null,
      closedCourseIds: ['stage-2', 'stage-1'],
    });
  });
});

describe('workspace home intent', () => {
  it('clears remembered course tabs before navigating home and stays there', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    localStorage.setItem(
      COURSE_TABS_STORAGE_KEY,
      JSON.stringify({ courseIds: ['stage-1'], activeCourseId: 'stage-1' }),
    );
    await render();

    await act(async () => (mocks.railProps?.onGoHome as () => void)());
    await act(async () => {});

    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace');
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(localStorage.getItem(COURSE_TABS_STORAGE_KEY)).toBeNull();
    expect(
      container?.querySelector('[data-testid="pro-workspace"]')?.getAttribute('data-ws-layout'),
    ).toBe('home');

    await render();
    await act(async () => {});
    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });
});

describe('the navigation rail default', () => {
  it('starts folded on the home surface, from the first render, without storing it', async () => {
    mocks.searchParams = new URLSearchParams('');

    await render();

    expect(mocks.railCollapsedSeen.length).toBeGreaterThan(0);
    expect(mocks.railCollapsedSeen.every((collapsed) => collapsed === true)).toBe(true);
    expect(localStorage.getItem(NAV_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it.each([
    ['0', false],
    ['1', true],
  ])('keeps a stored preference %s on the home surface', async (stored, collapsed) => {
    mocks.searchParams = new URLSearchParams('');
    localStorage.setItem(NAV_COLLAPSED_STORAGE_KEY, stored);

    await render();

    expect(mocks.railProps?.collapsed).toBe(collapsed);
  });

  it.each(['course=stage-1', 'session=session-1', 'view=library'])(
    'keeps the expanded default for the deep link ?%s',
    async (query) => {
      mocks.searchParams = new URLSearchParams(query);
      mocks.store.sessionId = query.startsWith('session=') ? 'session-1' : null;
      mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];

      await render();

      expect(mocks.railProps?.collapsed).toBe(false);
      expect(localStorage.getItem(NAV_COLLAPSED_STORAGE_KEY)).toBeNull();
    },
  );

  it('stays as entered when a conversation opens, and remembers the first toggle', async () => {
    mocks.searchParams = new URLSearchParams('');
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();

    await act(async () => (mocks.railProps?.onOpenSession as (id: string) => void)('session-1'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?session=session-1');
    expect(mocks.railProps?.collapsed).toBe(true);

    await act(async () => (mocks.railProps?.onToggleCollapsed as () => void)());
    expect(mocks.railProps?.collapsed).toBe(false);
    expect(localStorage.getItem(NAV_COLLAPSED_STORAGE_KEY)).toBe('0');
  });
});

/**
 * The bug this pair of assertions exists for: after "new chat" the middle column
 * showed a spinner and "connecting" forever. The pane must be handed a DRAFT (which is
 * what makes it an empty composer) and no status at all — a conversation that does
 * not exist has no run to report.
 */
describe('a new conversation is a live composer, not a loading pane', () => {
  it('hands the pane a draft and asks the network for nothing', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();

    await act(async () => (mocks.railProps?.onNewSession as () => void)());
    // The navigation lands and the store detaches, as it does in the browser.
    mocks.searchParams = new URLSearchParams('course=stage-1');
    mocks.store.sessionId = null;
    await render();
    await act(async () => {});

    expect(draft()).not.toBeNull();
    expect(mocks.startFirstMessage).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalledWith(
      '/api/v1/sessions',
      expect.objectContaining({ method: 'POST' }),
    );
    // No session meta fetch either: there is no session to fetch.
    for (const call of (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls) {
      expect(String(call[0])).not.toMatch(/\/api\/agent\/sessions\/session-1/);
    }
  });

  it('keeps reporting status for a conversation that really is attached', async () => {
    // The other direction: a pane WITH a session must still get its status, so the
    // fix cannot be "never show the connecting state".
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.store.status = 'connecting';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    await act(async () => {});

    expect(draft() ?? null).toBeNull();
  });
});

/**
 * A card in the chat opens the right pane, WHATEVER the right pane is doing.
 *
 * The cards used to label themselves open-aside / switch-to-tab / showing from the
 * pane's own state, which invited the reading that a card whose course is
 * already showing is somehow spent. It never was — and the case that had to be
 * nailed down is the one the label could not describe at all: the classroom
 * column is COLLAPSED, so "already open" and "not open" look identical to the
 * reader, and one press has to put the course on screen either way.
 *
 * `navigation.openCourse` is the whole interaction, so it is what these drive.
 */
describe('a course a generation run is still producing', () => {
  it('reaches the rail as generating, and the @ picker never offers it', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    mocks.courses = { ...mocks.courses!, classrooms: [classroom('stage-1'), classroom('stage-2')] };
    const run = {
      id: 'run-1',
      state: 'generating',
      stageId: 'stage-2',
      progress: { scenesCompleted: 2, scenesTotal: 8 },
    };
    mocks.ownerRuns = { runs: [run, { ...run, id: 'run-2', stageId: null }], forget: () => {} };
    await render();
    await act(async () => {});

    const page = await openMyCourses();
    const courseRuns = page.courseRuns as ReadonlyMap<string, unknown>;
    expect([...courseRuns.keys()]).toEqual(['stage-2']);
    expect(courseRuns.get('stage-2')).toBe(run);
    const navigation = mocks.chatPaneProps?.navigation as {
      courseOptions: ReadonlyArray<{ id: string }>;
      generatingCourseIds: ReadonlySet<string>;
    };
    expect(navigation.courseOptions.map((option) => option.id)).toEqual(['stage-1']);
    expect([...navigation.generatingCourseIds]).toEqual(['stage-2']);
    // The run with no course yet is My courses' placeholder card — and, having
    // no course, never a mention candidate.
    expect((page.pendingRuns as Array<{ id: string }>).map((r) => r.id)).toEqual(['run-2']);
    expect(navigation.courseOptions.some((option) => option.id === 'run-2')).toBe(false);
  });
});

describe('opening a course from a card in the conversation', () => {
  /** The capability the shell hands the chat pane — what a card calls. */
  const navigation = () =>
    mocks.chatPaneProps?.navigation as {
      readonly openCourse: (courseId: string) => void;
      readonly activeCourseId: string | null;
    };

  it('expands only the classroom when both pane preferences were collapsed', async () => {
    localStorage.setItem(CHAT_COLLAPSED_STORAGE_KEY, '1');
    localStorage.setItem(CLASSROOM_COLLAPSED_STORAGE_KEY, '1');
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    mocks.courses = { ...mocks.courses!, classrooms: [classroom('stage-1'), classroom('stage-2')] };
    await render();
    await act(async () => {});

    await act(async () => navigation().openCourse('stage-2'));

    expect(localStorage.getItem(CLASSROOM_COLLAPSED_STORAGE_KEY)).toBe('0');
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBe('1');
    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?session=session-1&course=stage-2');
  });

  it('expands a COLLAPSED classroom column and shows the course', async () => {
    // The reader folded the classroom away; the preference is remembered in
    // storage, which is what the shell reads on mount.
    localStorage.setItem(CLASSROOM_COLLAPSED_STORAGE_KEY, '1');
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    mocks.courses = { ...mocks.courses!, classrooms: [classroom('stage-1'), classroom('stage-2')] };
    await render();
    await act(async () => {});
    // Mounted but off screen — the column is folded away, which is precisely the
    // state the old cue could not describe.
    expect(mocks.classroomProps?.hidden).toBe(true);

    await act(async () => navigation().openCourse('stage-2'));
    await act(async () => {});

    // Unfolded, showing the course that was pressed…
    expect(localStorage.getItem(CLASSROOM_COLLAPSED_STORAGE_KEY)).toBe('0');
    expect(mocks.classroomProps?.hidden).toBe(false);
    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?session=session-1&course=stage-2');
    // …and the conversation is exactly where it was: one press, one pane.
    expect(localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY)).toBeNull();
    expect(container?.querySelector('[data-testid="chat-pane"]')).not.toBeNull();
  });

  it('switches an ALREADY OPEN classroom column to the pressed course', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    mocks.courses = { ...mocks.courses!, classrooms: [classroom('stage-1'), classroom('stage-2')] };
    await render();
    await act(async () => {});
    expect(navigation().activeCourseId).toBe('stage-1');

    await act(async () => navigation().openCourse('stage-2'));

    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?session=session-1&course=stage-2');
    expect(mocks.classroomProps?.hidden).toBe(false);
    expect(container?.querySelector('[data-testid="chat-pane"]')).not.toBeNull();
  });

  it('is a press with no state to read: the pane’s open set is not published', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    await render();
    await act(async () => {});
    // `openCourseIds` existed only so a card could say switch-to-tab / showing about
    // a tab. With the cue gone the contract does not carry it, and nothing can
    // grow a conditional card off it again.
    expect(navigation()).not.toHaveProperty('openCourseIds');
  });
});

describe('renaming a conversation from the workspace shell', () => {
  const rename = () =>
    mocks.railProps?.onRenameSession as (
      sessionId: string,
      title: string,
    ) => Promise<string | null>;

  const namedSession = (title: string | null = 'Old title') => ({
    id: 'session-1',
    stageId: 'stage-1',
    prompt: 'Build a course',
    title,
    status: 'succeeded' as const,
    createdAt: 1,
    updatedAt: 9,
  });

  const renderNamedSession = async (title: string | null = 'Old title') => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.store.sessionTitle = title;
    mocks.store.sessionPrompt = 'Build a course';
    mocks.sessionRows = [namedSession(title)];
    await render();
  };

  const visibleTitle = () =>
    (mocks.railProps?.sessions as readonly { id: string; title?: string | null }[]).find(
      (row) => row.id === 'session-1',
    )?.title;

  it('keeps a changed title in the owner snapshot through a later status event', async () => {
    mocks.renameSession.mockResolvedValue('New title');
    await renderNamedSession();

    await act(async () => {
      await rename()('session-1', 'New title');
    });
    await act(async () => mocks.ownerClient?.emitSessionStatus('session-1'));

    expect(visibleTitle()).toBe('New title');
    expect(mocks.updateSessionTitle.mock.calls).toEqual([
      ['session-1', 'New title', false],
      ['session-1', 'New title', true],
    ]);
    expect(mocks.updateSessionTitle.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.requestFullFetch.mock.invocationCallOrder[0]!,
    );
    expect(mocks.requestFullFetch).toHaveBeenCalledTimes(1);
    expect(mocks.requestFullFetch).toHaveBeenLastCalledWith();
  });

  it('reconciles a refused title in case the response was lost after commit', async () => {
    mocks.renameSession.mockRejectedValue(new Error('500'));
    await renderNamedSession();

    await act(async () => {
      await rename()('session-1', 'New title');
    });

    expect(mocks.requestFullFetch).toHaveBeenCalledTimes(1);
    expect(mocks.requestFullFetch).toHaveBeenLastCalledWith();
    expect(mocks.updateSessionTitle.mock.calls).toEqual([
      ['session-1', 'New title', false],
      ['session-1', 'Old title', true],
    ]);
    expect(mocks.updateSessionTitle.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.requestFullFetch.mock.invocationCallOrder[0]!,
    );
  });

  it('persists a queued undo after the first PATCH response fails ambiguously', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    mocks.renameSession.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await renderNamedSession();

    let renameA!: Promise<string | null>;
    let restoreOld!: Promise<string | null>;
    await act(async () => {
      renameA = rename()('session-1', 'Title A');
      restoreOld = rename()('session-1', 'Old title');
      await Promise.resolve();
    });
    expect(mocks.renameSession).toHaveBeenCalledTimes(1);
    expect(mocks.renameSession).toHaveBeenLastCalledWith('session-1', 'Title A');

    await act(async () => {
      first.reject(new Error('lost response'));
      await renameA;
      await Promise.resolve();
    });
    expect(mocks.renameSession).toHaveBeenCalledTimes(2);
    expect(mocks.renameSession).toHaveBeenLastCalledWith('session-1', 'Old title');

    await act(async () => {
      second.resolve('Old title');
      await restoreOld;
    });
    expect(mocks.store.sessionTitle).toBe('Old title');
  });

  it('keeps queued PATCHes in user order across a workspace shell replacement', async () => {
    const requests = new Map([
      ['Title A', deferred<string | null>()],
      ['Title B', deferred<string | null>()],
      ['Title C', deferred<string | null>()],
    ]);
    mocks.renameSession.mockImplementation(
      (_sessionId: string, title: string | null) => requests.get(title ?? '')!.promise,
    );
    await renderNamedSession();

    let renameA!: Promise<string | null>;
    let renameB!: Promise<string | null>;
    await act(async () => {
      renameA = rename()('session-1', 'Title A');
      renameB = rename()('session-1', 'Title B');
      await Promise.resolve();
    });
    expect(mocks.renameSession.mock.calls.map((call) => call[1])).toEqual(['Title A']);

    await act(async () => root?.unmount());
    root = null;
    mocks.sessionRows = [namedSession()];
    mocks.store.sessionTitle = 'Old title';
    await render();
    mocks.setSessionTitle.mockClear();

    let renameC!: Promise<string | null>;
    await act(async () => {
      renameC = rename()('session-1', 'Title C');
      await Promise.resolve();
    });
    // A component replacement must not create a second writer for this session.
    expect(mocks.renameSession.mock.calls.map((call) => call[1])).toEqual(['Title A']);

    await act(async () => {
      requests.get('Title A')!.resolve('Title A');
      await renameA;
      await Promise.resolve();
    });
    expect(mocks.setSessionTitle).not.toHaveBeenCalledWith('Title A');
    expect(mocks.renameSession.mock.calls.map((call) => call[1])).toEqual(['Title A', 'Title B']);

    await act(async () => {
      requests.get('Title B')!.reject(new Error('retired request failed'));
      await renameB;
      await Promise.resolve();
    });
    expect(mocks.renameSession.mock.calls.map((call) => call[1])).toEqual([
      'Title A',
      'Title B',
      'Title C',
    ]);

    await act(async () => {
      requests.get('Title C')!.resolve('Title C');
      await renameC;
    });
    expect(mocks.setSessionTitle).not.toHaveBeenCalledWith('Title B');
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.store.sessionTitle).toBe('Title C');
  });

  it('rolls a refused second rename back to the first committed title', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    mocks.renameSession.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await renderNamedSession();

    let renameA!: Promise<string | null>;
    let renameB!: Promise<string | null>;
    await act(async () => {
      renameA = rename()('session-1', 'Title A');
      renameB = rename()('session-1', 'Title B');
      await Promise.resolve();
    });
    expect(mocks.renameSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve('Title A');
      await renameA;
      await Promise.resolve();
    });
    expect(mocks.renameSession).toHaveBeenLastCalledWith('session-1', 'Title B');

    await act(async () => {
      second.reject(new Error('500'));
      await renameB;
    });
    expect(visibleTitle()).toBe('Title A');
    expect(mocks.store.sessionTitle).toBe('Title A');
  });
});

describe('owner title projection in the workspace shell', () => {
  const session = (id: string, title: string | null) => ({
    id,
    stageId: `stage-${id}`,
    prompt: `${id} prompt`,
    title,
    status: 'succeeded' as const,
    createdAt: 1,
    updatedAt: 9,
  });

  beforeEach(() => {
    mocks.searchParams = new URLSearchParams('session=session-1');
    mocks.store.sessionId = 'session-1';
    mocks.store.sessionTitle = 'Attached title';
  });

  it.each([
    { name: 'rename', title: 'Pending title' },
    { name: 'clear', title: null },
  ])('force-seeds a pending $name even before its owner row exists', async ({ title }) => {
    // Deliberately equal: writing this source, rather than observing a value
    // change, must mark it authoritative. This is essential for null -> null.
    mocks.store.sessionTitle = title;
    mocks.sessionRows = [];
    mocks.unconfirmedSessionTitles.set('session-1', title);

    await render();

    expect(mocks.setSessionTitle).toHaveBeenCalledWith(title);
    expect(mocks.store.sessionTitle).toBe(title);
  });

  it.each([
    { name: 'changed title', initial: 'Attached title', next: 'Recovered title' },
    { name: 'equal-value clear', initial: null, next: null },
  ])('applies a full owner-list snapshot with a $name', async ({ initial, next }) => {
    mocks.store.sessionTitle = initial;
    mocks.sessionRows = [session('session-1', initial)];
    await render();
    mocks.setSessionTitle.mockClear();

    await act(async () => mocks.ownerClient?.reconcileSessions([session('session-1', next)]));

    expect(
      (mocks.railProps?.sessions as readonly { id: string; title?: string | null }[])[0]?.title,
    ).toBe(next);
    expect(mocks.setSessionTitle).toHaveBeenCalledWith(next);
  });

  it('does not let a sparse status publication overwrite a newer detail title', async () => {
    mocks.sessionRows = [session('session-1', 'List title')];
    await render();
    mocks.store.sessionTitle = 'Detail title';
    mocks.setSessionTitle.mockClear();

    await act(async () => mocks.ownerClient?.emitSessionStatus('session-1'));

    expect(mocks.setSessionTitle).not.toHaveBeenCalled();
    expect(mocks.store.sessionTitle).toBe('Detail title');
  });
});

describe('the global search', () => {
  const searchShown = () => container?.querySelector('[data-testid="workspace-search"]') !== null;
  const chord = (init: KeyboardEventInit) =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, ...init }));
    });

  it('opens and closes with the platform chord, and from the rail', async () => {
    await render();
    expect(searchShown()).toBe(false);
    // jsdom is not a Mac: Ctrl+K.
    await chord({ metaKey: true });
    expect(searchShown()).toBe(false);
    await chord({ ctrlKey: true });
    expect(searchShown()).toBe(true);
    await chord({ ctrlKey: true });
    expect(searchShown()).toBe(false);

    await act(async () => (mocks.railProps?.onOpenSearch as () => void)());
    expect(searchShown()).toBe(true);
    await act(async () => (mocks.searchProps?.onOpenChange as (open: boolean) => void)(false));
    expect(searchShown()).toBe(false);
  });

  it('starts a new chat with the platform chord, as the rail’s button does', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    mocks.routerPush.mockClear();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true }));
    });
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace');
  });

  it('leaves the chord to an editor that already handled it', async () => {
    await render();
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true });
    event.preventDefault();
    await act(async () => {
      window.dispatchEvent(event);
    });
    expect(searchShown()).toBe(false);
  });

  it('opens a material on the knowledge base, located', async () => {
    await render();
    await chord({ ctrlKey: true });
    await act(async () =>
      (mocks.searchProps?.onOpenMaterial as (material: unknown) => void)({
        materialId: 'm1',
        name: 'worksheet.pdf',
      }),
    );
    expect(String(mocks.routerPush.mock.calls.at(-1)?.[0])).toContain('view=library');
    expect(mocks.libraryProps?.locate).toMatchObject({ materialId: 'm1', name: 'worksheet.pdf' });
  });

  it('opens chats and courses through the shell’s own handlers', async () => {
    await render();
    await chord({ ctrlKey: true });
    expect(mocks.searchProps?.onOpenSession).toBe(mocks.railProps?.onOpenSession);
    expect(mocks.searchProps?.onOpenView).toBe(mocks.railProps?.onOpenView);
  });
});

describe('a conversation that is gone from the server', () => {
  it.each([
    ['session=session-1', '/workspace'],
    ['session=session-1&course=stage-1', '/workspace?course=stage-1'],
  ])('is left without a way back to it: %s', async (search, left) => {
    mocks.searchParams = new URLSearchParams(search);
    mocks.store.sessionId = 'session-1';
    await render();
    const gone = vi.mocked(useWorkbenchStream).mock.lastCall![1]!;
    await act(async () => gone('session-of-before'));
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    await act(async () => gone('session-1'));
    expect(mocks.routerReplace).toHaveBeenLastCalledWith(left);
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });
});

describe('My courses', () => {
  it('refreshes once per visit, including after browsing a course', async () => {
    await render();
    const reload = mocks.courses!.reload;
    expect(reload).not.toHaveBeenCalled();
    const page = await openMyCourses();
    await render();
    expect(reload).toHaveBeenCalledTimes(1);

    await act(async () => (page.onOpenCourse as (id: string) => void)('stage-1'));
    expect(reload).toHaveBeenCalledTimes(1);
    await openMyCourses();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('lets the initial discovery load serve a direct visit', async () => {
    mocks.searchParams = new URLSearchParams('view=courses');
    mocks.courses!.state = 'loading';
    await render();
    expect(mocks.coursesPageProps).not.toBeNull();
    mocks.courses!.state = 'ready';
    await render();
    expect(mocks.courses!.reload).not.toHaveBeenCalled();
  });
});

describe('the knowledge base page', () => {
  const libraryShown = () =>
    container?.querySelector('[data-testid="pro-workspace-library"]') !== null;
  const layout = () =>
    container?.querySelector('[data-testid="pro-workspace"]')?.getAttribute('data-ws-layout');
  const openLibrary = async () => {
    const onOpenView = mocks.railProps?.onOpenView as (view: string) => void;
    expect(onOpenView).toBeTypeOf('function');
    await act(async () => onOpenView('library'));
  };

  it('opens from the rail into the main area, leaving the conversation mounted', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    expect(mocks.railProps?.activeView).toBe(null);
    mocks.detach.mockClear();

    await openLibrary();

    expect(mocks.routerPush).toHaveBeenCalledWith('/workspace?session=session-1&view=library');
    expect(libraryShown()).toBe(true);
    expect(layout()).toBe('view:library');
    expect(mocks.railProps?.activeView).toBe('library');
    // Hidden, not unmounted: the run's stream and the draft survive the page.
    expect(container?.querySelector('[data-testid="chat-pane"]')).not.toBeNull();
    expect(mocks.chatPaneProps?.hidden).toBe(true);
    expect(mocks.detach).not.toHaveBeenCalled();
  });

  it('keeps the page and adds no history entry when the agent creates a course under it', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    await render();
    await openLibrary();
    expect(mocks.routerPush).toHaveBeenCalledTimes(1);

    mocks.store.stageLinkStageIds = ['stage-1'];
    await render();
    await act(async () => {});

    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-1&course=stage-1&view=library',
    );
    // One Back from the page still leaves it: the course arrived by replace.
    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    expect(libraryShown()).toBe(true);
    expect(container?.querySelector('[data-testid="classroom-pane"]')).not.toBeNull();
    expect(mocks.classroomProps?.hidden).toBe(true);
  });

  it('stays open when a first message sent before it opened creates its session', async () => {
    const started = deferred<{
      sessionId: string;
      elementRefsAccepted: boolean;
    }>();
    mocks.startFirstMessage.mockReturnValue(started.promise);
    await render();
    await talkAboutCourse();
    let sent: Promise<unknown> | undefined;
    await act(async () => {
      sent = draft()!.start({ text: '讲一讲', materials: [], elementRefs: [], courseRefs: [] });
    });

    await openLibrary();
    await act(async () => {
      started.resolve({
        sessionId: 'session-new',
        elementRefsAccepted: true,
      });
      await sent;
    });

    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-new&course=stage-1&view=library',
    );
    expect(libraryShown()).toBe(true);
  });

  it('stays open when a conversation the home composer was creating arrives', async () => {
    mocks.searchParams = new URLSearchParams();
    await render();
    // The home composer's completion, held across the page opening.
    const onOpenSession = mocks.homeProps?.onOpenSession as (id: string) => void;
    expect(onOpenSession).toBeTypeOf('function');

    await openLibrary();
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?view=library');
    await act(async () => onOpenSession('session-made'));

    expect(mocks.routerReplace).toHaveBeenLastCalledWith(
      '/workspace?session=session-made&view=library',
    );
    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    expect(mocks.requestFullFetch).toHaveBeenCalled();
    expect(libraryShown()).toBe(true);
  });

  it('stays open when the rail deletes the conversation under it', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    (mocks.courses as { deleteCourse: ReturnType<typeof vi.fn> }).deleteCourse = vi.fn(
      async () => true,
    );
    await render();
    await openLibrary();

    await act(async () => (mocks.railProps?.onSessionDeleted as (id: string) => void)('session-1'));
    expect(mocks.routerReplace).toHaveBeenLastCalledWith('/workspace?course=stage-1&view=library');
    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    expect(libraryShown()).toBe(true);
  });

  it('does not close when the conversation under it is gone from the server', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1');
    mocks.store.sessionId = 'session-1';
    await render();
    await openLibrary();
    await act(async () => vi.mocked(useWorkbenchStream).mock.lastCall![1]!('session-1'));
    expect(mocks.routerReplace).toHaveBeenLastCalledWith('/workspace?view=library');
    expect(libraryShown()).toBe(true);
  });

  it('closes when the teacher opens a conversation, goes home or starts a new one', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [
      { id: 'session-1', stageId: 'stage-1', updatedAt: 9 },
      { id: 'session-2', stageId: 'stage-1', updatedAt: 8 },
    ];
    await render();

    await openLibrary();
    await act(async () => (mocks.railProps?.onOpenSession as (id: string) => void)('session-2'));
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?session=session-2');
    expect(libraryShown()).toBe(false);

    await openLibrary();
    await act(async () => (mocks.railProps?.onGoHome as () => void)());
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace');
    expect(libraryShown()).toBe(false);

    await openLibrary();
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?view=library');
    await act(async () => (mocks.railProps?.onNewSession as () => void)());
    expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace');
    expect(libraryShown()).toBe(false);
  });

  describe('through real browser history', () => {
    /** The real history stack under the call counters the other tests read. */
    const useRealHistory = (url: string) => {
      vi.mocked(window.history.pushState).mockImplementation((state, unused, next) => {
        History.prototype.pushState.call(window.history, state, unused, next);
        mocks.routerPush(String(next));
      });
      vi.mocked(window.history.replaceState).mockImplementation((state, unused, next) => {
        History.prototype.replaceState.call(window.history, state, unused, next);
        mocks.routerReplace(String(next));
      });
      History.prototype.replaceState.call(window.history, null, '', url);
    };
    const travel = async (direction: 'back' | 'forward') => {
      await act(async () => {
        const popped = new Promise<void>((resolve) =>
          window.addEventListener('popstate', () => resolve(), { once: true }),
        );
        window.history[direction]();
        await popped;
      });
      await act(async () => {});
    };

    beforeEach(() => {
      useRealHistory('/workspace?session=session-1');
      mocks.searchParams = new URLSearchParams('session=session-1');
      mocks.store.sessionId = 'session-1';
      mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    });

    it('refreshes My courses when Back returns from the knowledge base', async () => {
      await render();
      await openMyCourses();
      await openLibrary();
      vi.mocked(mocks.courses!.reload as () => Promise<void>).mockClear();
      await travel('back');
      expect(mocks.railProps?.activeView).toBe('courses');
      expect(mocks.courses!.reload).toHaveBeenCalledTimes(1);
    });

    it('goes Back and Forward across the page after the agent created a course under it', async () => {
      await render();
      await openLibrary();
      mocks.store.stageLinkStageIds = ['stage-1'];
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1&view=library');

      await travel('back');
      expect(window.location.search).toBe('?session=session-1');
      expect(libraryShown()).toBe(false);
      // The course the agent already opened is not opened again over Back.
      expect(mocks.routerPush).toHaveBeenCalledTimes(1);

      await travel('forward');
      expect(window.location.search).toBe('?session=session-1&course=stage-1&view=library');
      expect(libraryShown()).toBe(true);
      expect(mocks.classroomProps?.browser).toMatchObject({ activeCourseId: 'stage-1' });
      expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    });

    it('R6 Back closes the background course view but keeps the saved course reopenable by URL', async () => {
      await render();
      await openLibrary();
      mocks.store.stageLinkStageIds = ['stage-1'];
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1&view=library');
      await travel('back');
      expect(window.location.search).toBe('?session=session-1');
      expect(libraryShown()).toBe(false);
      expect(
        (
          mocks.chatPaneProps?.navigation as {
            activeCourseId: string | null;
            courseOptions: ReadonlyArray<{ id: string }>;
          }
        ).activeCourseId,
      ).toBeNull();
      expect(
        (
          mocks.chatPaneProps?.navigation as { courseOptions: ReadonlyArray<{ id: string }> }
        ).courseOptions.map((c) => c.id),
      ).toContain('stage-1');
      expect(
        (mocks.courses as { deleteCourse: ReturnType<typeof vi.fn> }).deleteCourse,
      ).not.toHaveBeenCalled();
      // A fresh navigation to the course URL can still open the saved course.
      await act(async () => root?.unmount());
      root = null;
      mocks.searchParams = new URLSearchParams('course=stage-1');
      History.prototype.replaceState.call(window.history, null, '', '/workspace?course=stage-1');
      await render();
      expect(mocks.classroomProps?.browser).toMatchObject({ activeCourseId: 'stage-1' });
    });

    it('leaves the page by its way back to what it covered, and Back returns to the page', async () => {
      await render();
      await openLibrary();
      expect(window.location.search).toBe('?session=session-1&view=library');
      const onLeave = mocks.libraryProps?.onLeave as () => void;
      expect(onLeave).toBeTypeOf('function');

      await act(async () => onLeave());
      // A navigation that drops the view (pushed), not a history step.
      expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?session=session-1');
      expect(window.location.search).toBe('?session=session-1');
      expect(libraryShown()).toBe(false);
      expect(mocks.chatPaneProps?.hidden).toBe(false);

      await travel('back');
      expect(window.location.search).toBe('?session=session-1&view=library');
      expect(libraryShown()).toBe(true);
    });

    it('leaves a page opened from a pasted link, with no history to go back to', async () => {
      useRealHistory('/workspace?view=library');
      mocks.searchParams = new URLSearchParams('view=library');
      mocks.store.sessionId = null;
      mocks.sessionRows = [];
      await render();
      expect(libraryShown()).toBe(true);

      await act(async () => (mocks.libraryProps?.onLeave as () => void)());
      expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace');
      expect(window.location.search).toBe('');
      expect(libraryShown()).toBe(false);
      expect(layout()).toBe('home');
      // Pushed: Back still reaches the page the link opened.
      await travel('back');
      expect(window.location.search).toBe('?view=library');
      expect(libraryShown()).toBe(true);
    });

    it('opens the course of a finished course-producing request reopened without tab memory, with no preview', async () => {
      const { createInitialSessionState, foldEvent } = await vi.importActual<
        typeof import('@/lib/workbench/session-store')
      >('@/lib/workbench/session-store');
      let id = 0;
      let folded: import('@/lib/workbench/session-store').WorkbenchFold =
        createInitialSessionState();
      const event = (type: string, data: unknown = {}) => {
        folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
      };
      event('session_start', { prompt: 'Make a course' });
      event('tool_execution_start', {
        toolCallId: 'create',
        toolName: 'create_stage',
        args: { title: 'Course' },
      });
      event('stage_link', { stageId: 'stage-1' });
      event('tool_execution_end', {
        toolCallId: 'create',
        toolName: 'create_stage',
        result: { content: [], details: { stageId: 'stage-1', title: 'Course' } },
      });
      event('tool_execution_start', {
        toolCallId: 'scene',
        toolName: 'generate_scene',
        args: { stageId: 'stage-1', order: 1, type: 'slide' },
      });
      event('checkpoint', { stageId: 'stage-1', order: 0, sceneId: 'first' });
      event('tool_execution_end', {
        toolCallId: 'scene',
        toolName: 'generate_scene',
        result: { content: [], details: { stageId: 'stage-1', order: 1, sceneId: 'first' } },
      });
      // Reopened later: replayed, finished, no course tab remembered.
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        status: 'succeeded',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      await render();
      // Its course is what the conversation is working on: the pane shows it,
      // straight away, with no preview standing in for a course that exists.
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      await render();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
    });

    it('shows no placeholder for a follow-up question answered after the course exists', async () => {
      const { createInitialSessionState, foldEvent } = await vi.importActual<
        typeof import('@/lib/workbench/session-store')
      >('@/lib/workbench/session-store');
      let id = 0;
      let folded: import('@/lib/workbench/session-store').WorkbenchFold =
        createInitialSessionState();
      const event = (type: string, data: unknown = {}) => {
        folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
      };
      event('session_start', { prompt: 'Make a course' });
      event('tool_execution_start', { toolCallId: 'create', toolName: 'create_stage', args: {} });
      event('stage_link', { stageId: 'stage-1' });
      event('tool_execution_end', {
        toolCallId: 'create',
        toolName: 'create_stage',
        result: { content: [], details: { stageId: 'stage-1', title: 'Course' } },
      });
      event('tool_execution_start', {
        toolCallId: 'page',
        toolName: 'generate_scene',
        args: { stageId: 'stage-1', order: 1, type: 'slide' },
      });
      event('checkpoint', { tool: 'generate_scene', stageId: 'stage-1', order: 1, sceneId: 's1' });
      event('tool_execution_end', { toolCallId: 'page', toolName: 'generate_scene', result: {} });
      event('tool_execution_start', { toolCallId: 'ask', toolName: 'ask_user', args: {} });
      event('user_question', {
        question: 'Want me to add a quiz?',
        options: [{ id: 'y', label: 'Yes' }],
      });
      event('tool_execution_end', { toolCallId: 'ask', toolName: 'ask_user', result: {} });
      event('agent_end');
      event('session_end', { status: 'succeeded' });
      event('user_message', { text: 'Yes', delivery: 'queued' });
      event('session_resumed', { reason: 'follow_up' });
      event('tool_execution_start', {
        toolCallId: 'quiz',
        toolName: 'generate_scene',
        args: { stageId: 'stage-1', order: 2, type: 'quiz' },
      });
      // Opened fresh (no course tab memory) while the follow-up runs.
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        status: 'running',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      await render();
      await render();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      // The pane is the course the follow-up works on.
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      // Shown in place of the URL it was opened at, not as a step of its own.
      expect(mocks.routerPush).not.toHaveBeenCalled();
    });

    it('gives a new course its placeholder when the request only read an existing one', async () => {
      // "Make a grade-5 version of my refraction course": stage-1 (with scenes)
      // is read, and a new course is being created.
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Make a grade-5 version of my refraction course' },
        {
          key: 'r',
          kind: 'tool',
          text: '',
          toolName: 'read_stage',
          toolState: 'done',
          toolArgs: { stageId: 'stage-1' },
        },
        { key: 'c', kind: 'tool', text: '', toolName: 'create_stage', toolState: 'running' },
      ];
      await render();
      await render();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).not.toBeNull();
    });

    describe('a run that ends right after its first page', () => {
      const build = async () => {
        const { createInitialSessionState, foldEvent } = await vi.importActual<
          typeof import('@/lib/workbench/session-store')
        >('@/lib/workbench/session-store');
        let id = 0;
        let folded: import('@/lib/workbench/session-store').WorkbenchFold =
          createInitialSessionState();
        const event = (type: string, data: unknown = {}) => {
          folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
        };
        event('session_start', { prompt: 'Make a course' });
        event('tool_execution_start', {
          toolCallId: 'create',
          toolName: 'create_stage',
          args: { title: 'Course' },
        });
        event('stage_link', { stageId: 'stage-1' });
        event('tool_execution_end', {
          toolCallId: 'create',
          toolName: 'create_stage',
          result: { content: [], details: { stageId: 'stage-1', title: 'Course' } },
        });
        event('tool_execution_start', {
          toolCallId: 'scene',
          toolName: 'generate_scene',
          args: { stageId: 'stage-1', order: 1, type: 'slide' },
        });
        const attach = (status: string) =>
          Object.assign(mocks.store, folded, {
            sessionId: 'session-1',
            status,
            replaying: false,
            replayedStageLinkCount: 1,
          });
        // Attached mid-run: the course's link is already in the replay baseline.
        attach('running');
        await render();
        await render();
        expect(
          container?.querySelector('[data-testid="workspace-request-activity"]'),
        ).not.toBeNull();
        // The page lands and the run ends in the same batch.
        const finish = async () => {
          event('checkpoint', {
            tool: 'generate_scene',
            stageId: 'stage-1',
            order: 1,
            sceneId: 'first',
          });
          event('tool_execution_end', {
            toolCallId: 'scene',
            toolName: 'generate_scene',
            result: {},
          });
          event('agent_end');
          event('session_end', { status: 'succeeded' });
          attach('succeeded');
          await render();
          await render();
        };
        return { finish };
      };

      it('still turns the preview into the course', async () => {
        const { finish } = await build();
        await finish();
        expect(window.location.search).toBe('?session=session-1&course=stage-1');
        expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      });

      it('does not open a course whose tab the user closed meanwhile', async () => {
        const { finish } = await build();
        localStorage.setItem(
          COURSE_TABS_STORAGE_KEY,
          JSON.stringify({ courseIds: [], closedCourseIds: ['stage-1'], activeCourseId: null }),
        );
        await finish();
        expect(window.location.search).toBe('?session=session-1');
        expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      });

      it('does not open the course when the preview was closed for this request', async () => {
        const { finish } = await build();
        const close = container?.querySelector<HTMLButtonElement>(
          '[data-testid="workspace-course-tab-close-request-preview"]',
        );
        await act(async () => close?.click());
        await render();
        expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
        await finish();
        expect(window.location.search).toBe('?session=session-1');
      });
    });

    it('opens every course of a replayed series at its first scene, not only the first', async () => {
      const { createInitialSessionState, foldEvent } = await vi.importActual<
        typeof import('@/lib/workbench/session-store')
      >('@/lib/workbench/session-store');
      let id = 0;
      let folded: import('@/lib/workbench/session-store').WorkbenchFold =
        createInitialSessionState();
      const event = (type: string, data: unknown = {}) => {
        folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
      };
      event('session_start', { prompt: 'Make a two-unit series' });
      for (const stageId of ['stage-1', 'stage-2']) {
        event('tool_execution_start', {
          toolCallId: `create-${stageId}`,
          toolName: 'create_stage',
          args: { title: stageId },
        });
        event('stage_link', { stageId });
        event('tool_execution_end', {
          toolCallId: `create-${stageId}`,
          toolName: 'create_stage',
          result: { content: [], details: { stageId, title: stageId } },
        });
      }
      mocks.courses = {
        ...mocks.courses!,
        classrooms: [
          { ...classroom('stage-1'), sceneCount: 0 },
          { ...classroom('stage-2'), sceneCount: 0 },
        ],
      };
      // Reloaded mid-run: both links are in the replay baseline.
      const attach = () =>
        Object.assign(mocks.store, folded, {
          existingCourse: false,
          sessionId: 'session-1',
          status: 'running',
          replaying: false,
          replayedStageLinkCount: 2,
        });
      attach();
      const ready = new Set<string>();
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = String(input);
        const stageId = url.includes('stage-2') ? 'stage-2' : 'stage-1';
        return {
          ok: true,
          status: 200,
          json: async () =>
            isSnapshotRead(url)
              ? snapshotBody({
                  rev: 1,
                  scenes: ready.has(stageId) ? [{ id: `first-${stageId}`, order: 0, rev: 1 }] : [],
                })
              : scenesBody([{ id: `first-${stageId}`, stageId }]),
        } as Response;
      });
      await render();
      await render();
      expect(window.location.search).toBe('?session=session-1');

      ready.add('stage-1');
      event('tool_execution_start', {
        toolCallId: 'scene-stage-1',
        toolName: 'generate_scene',
        args: { stageId: 'stage-1', order: 1, type: 'slide' },
      });
      event('checkpoint', { stageId: 'stage-1', order: 0, sceneId: 'first-stage-1' });
      attach();
      await render();
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');

      ready.add('stage-2');
      event('tool_execution_start', {
        toolCallId: 'scene-stage-2',
        toolName: 'generate_scene',
        args: { stageId: 'stage-2', order: 1, type: 'slide' },
      });
      event('checkpoint', { stageId: 'stage-2', order: 0, sceneId: 'first-stage-2' });
      attach();
      await render();
      await render();
      // The second course opens as a tab beside the first, which stays active.
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      const tabs = mocks.classroomProps?.browser as {
        tabs: readonly { id: string }[];
        activeCourseId: string;
      };
      expect(tabs.tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
      expect(tabs.activeCourseId).toBe('stage-1');
    });

    describe('a series whose pages land as durable receipts', () => {
      const build = async () => {
        const { createInitialSessionState, foldEvent } = await vi.importActual<
          typeof import('@/lib/workbench/session-store')
        >('@/lib/workbench/session-store');
        let id = 0;
        let folded: import('@/lib/workbench/session-store').WorkbenchFold =
          createInitialSessionState();
        const event = (type: string, data: unknown = {}) => {
          folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
        };
        event('session_start', { prompt: 'Make a two-unit series' });
        for (const stageId of ['stage-1', 'stage-2']) {
          event('tool_execution_start', {
            toolCallId: `create-${stageId}`,
            toolName: 'create_stage',
            args: { title: stageId },
          });
          event('stage_link', { stageId });
          event('tool_execution_end', {
            toolCallId: `create-${stageId}`,
            toolName: 'create_stage',
            result: { content: [], details: { stageId, title: stageId } },
          });
        }
        const page = (stageId: string) => {
          event('tool_execution_start', {
            toolCallId: `scene-${stageId}`,
            toolName: 'generate_scene',
            args: { stageId, order: 1, type: 'slide' },
          });
          event('checkpoint', { stageId, order: 0, sceneId: `first-${stageId}` });
          event('tool_execution_end', {
            toolCallId: `scene-${stageId}`,
            toolName: 'generate_scene',
            result: {},
          });
        };
        mocks.courses = {
          ...mocks.courses!,
          classrooms: [
            { ...classroom('stage-1'), sceneCount: 0 },
            { ...classroom('stage-2'), sceneCount: 0 },
          ],
        };
        const attach = () =>
          Object.assign(mocks.store, folded, {
            sessionId: 'session-1',
            status: 'running',
            replaying: false,
            replayedStageLinkCount: 2,
          });
        const tabs = () =>
          mocks.classroomProps?.browser as {
            tabs: readonly { id: string }[];
            activeCourseId: string;
          };
        return { page, attach, tabs };
      };

      it('opens a series already paged in the log in one transition, its first page on screen', async () => {
        const { page, attach, tabs } = await build();
        page('stage-1');
        page('stage-2');
        attach();
        await render();
        await render();
        expect(tabs().tabs.map((tab) => tab.id)).toEqual(['stage-1', 'stage-2']);
        expect(tabs().activeCourseId).toBe('stage-1');
        expect(mocks.routerPush).toHaveBeenCalledTimes(1);
        // No readiness reads: the page receipt is the fact.
        expect(
          vi.mocked(fetch).mock.calls.filter(([url]) => isSnapshotRead(String(url))),
        ).toHaveLength(0);
      });

      it('turns the preview into the course whose page landed first; a later one joins behind it', async () => {
        const { page, attach, tabs } = await build();
        attach();
        await render();
        await render();
        expect(
          container?.querySelector('[data-testid="workspace-request-activity"]'),
        ).not.toBeNull();
        page('stage-2');
        attach();
        await render();
        await render();
        expect(window.location.search).toBe('?session=session-1&course=stage-2');
        expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
        page('stage-1');
        attach();
        await render();
        await render();
        expect(tabs().tabs.map((tab) => tab.id)).toEqual(['stage-2', 'stage-1']);
        expect(tabs().activeCourseId).toBe('stage-2');
        expect(window.location.search).toBe('?session=session-1&course=stage-2');
      });
    });

    it('keeps a course created before a question with its request, and hands off after the answer', async () => {
      const { createInitialSessionState, foldEvent } = await vi.importActual<
        typeof import('@/lib/workbench/session-store')
      >('@/lib/workbench/session-store');
      let id = 0;
      let folded: import('@/lib/workbench/session-store').WorkbenchFold =
        createInitialSessionState();
      const event = (type: string, data: unknown = {}) => {
        folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
      };
      event('session_start', { prompt: 'Make a course' });
      event('tool_execution_start', {
        toolCallId: 'create',
        toolName: 'create_stage',
        args: { title: 'Course' },
      });
      event('stage_link', { stageId: 'stage-1' });
      event('tool_execution_end', {
        toolCallId: 'create',
        toolName: 'create_stage',
        result: { content: [], details: { stageId: 'stage-1', title: 'Course' } },
      });
      event('tool_execution_start', {
        toolCallId: 'ask',
        toolName: 'ask_user',
        args: { question: 'Which audience?', options: [{ id: 'a', label: 'Students' }] },
      });
      event('tool_execution_end', {
        toolCallId: 'ask',
        toolName: 'ask_user',
        isError: false,
        result: { content: [], details: {} },
      });
      event('user_question', {
        question: 'Which audience?',
        options: [{ id: 'a', label: 'Students' }],
      });
      event('agent_end');
      event('session_end', { status: 'succeeded' });
      event('user_message', { text: 'Students', delivery: 'queued' });
      event('tool_execution_start', {
        toolCallId: 'scene',
        toolName: 'generate_scene',
        args: { stageId: 'stage-1', order: 1, type: 'slide' },
      });
      // Attached late (a reload after the answer): every link so far is replayed.
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        status: 'running',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      let ready = false;
      vi.mocked(fetch).mockImplementation(
        async (input) =>
          ({
            ok: true,
            status: 200,
            json: async () =>
              isSnapshotRead(String(input))
                ? snapshotBody({ rev: 1, scenes: ready ? [{ id: 'first', order: 0, rev: 1 }] : [] })
                : scenesBody([{ id: 'first', stageId: 'stage-1' }]),
          }) as Response,
      );
      await render();
      await render();
      expect(window.location.search).toBe('?session=session-1');
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).not.toBeNull();
      ready = true;
      event('checkpoint', { stageId: 'stage-1', order: 0, sceneId: 'first' });
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        status: 'running',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
    });

    it('hands off a replayed create_stage from the active request after the first checkpoint', async () => {
      const { createInitialSessionState, foldEvent } = await vi.importActual<
        typeof import('@/lib/workbench/session-store')
      >('@/lib/workbench/session-store');
      let id = 0;
      let folded: import('@/lib/workbench/session-store').WorkbenchFold =
        createInitialSessionState();
      const event = (type: string, data: unknown = {}) => {
        folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
      };
      event('session_start', { prompt: 'Make a course' });
      event('tool_execution_start', {
        toolCallId: 'create',
        toolName: 'create_stage',
        args: { title: 'Course' },
      });
      event('stage_link', { stageId: 'stage-1' });
      event('tool_execution_end', {
        toolCallId: 'create',
        toolName: 'create_stage',
        result: { content: [], details: { stageId: 'stage-1', title: 'Course' } },
      });
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      await render();
      expect(window.location.search).toBe('?session=session-1');
      mocks.store.chat = [
        ...folded.chat,
        { key: 'text', kind: 'assistant', text: 'Generating', streaming: true },
      ];
      await render();
      expect(window.location.search).toBe('?session=session-1');
      event('tool_execution_start', {
        toolCallId: 'scene',
        toolName: 'generate_scene',
        args: { stageId: 'stage-1', order: 1, type: 'slide' },
      });
      event('checkpoint', { stageId: 'stage-1', order: 0, sceneId: 'first' });
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    });

    it.each([
      'terminal',
      'old-request',
      'link-only',
      'closed',
      'remembered-open',
      'replaying',
    ] as const)('does not promote a replayed %s link into a classroom', async (reason) => {
      mocks.store.status = reason === 'terminal' ? 'succeeded' : 'running';
      mocks.store.stageLinkStageIds = ['stage-1'];
      mocks.store.replayedStageLinkCount = 1;
      mocks.store.replaying = reason === 'replaying';
      mocks.store.chat = [
        { key: 'user', kind: 'user', text: 'Make a course' },
        ...(reason === 'link-only'
          ? []
          : [
              {
                key: 'created',
                kind: 'tool' as const,
                text: '',
                toolName: 'create_stage',
                toolState: 'done' as const,
                toolDetails: { stageId: 'stage-1' },
              },
            ]),
        ...(reason === 'old-request'
          ? [{ key: 'next', kind: 'user' as const, text: 'A new question' }]
          : []),
      ];
      if (reason === 'remembered-open')
        localStorage.setItem(
          COURSE_TABS_STORAGE_KEY,
          JSON.stringify({ courseIds: ['stage-1'], activeCourseId: 'stage-1' }),
        );
      if (reason === 'closed')
        localStorage.setItem(
          COURSE_TABS_STORAGE_KEY,
          JSON.stringify({
            courseIds: [],
            activeCourseId: null,
            closedCourseIds: ['stage-1'],
          }),
        );
      vi.mocked(fetch).mockImplementation(
        async (input) =>
          ({
            ok: true,
            status: 200,
            json: async () =>
              isSnapshotRead(String(input))
                ? snapshotBody({ rev: 1, scenes: [{ id: 'first', order: 0, rev: 1 }] })
                : scenesBody([{ id: 'first', stageId: 'stage-1' }]),
          }) as Response,
      );
      await render();
      expect(window.location.search).toBe('?session=session-1');
      expect(mocks.routerPush).not.toHaveBeenCalled();
      mocks.store.replaying = false;
    });

    it('promotes a replayed create_stage retry (reused) from the active request', async () => {
      mocks.store.status = 'running';
      mocks.store.stageLinkStageIds = ['stage-1'];
      mocks.store.replayedStageLinkCount = 1;
      mocks.store.chat = [
        { key: 'user', kind: 'user', text: 'Make a course' },
        {
          key: 'created',
          kind: 'tool',
          text: '',
          toolName: 'create_stage',
          toolState: 'done',
          toolDetails: { stageId: 'stage-1', reused: true },
        },
        {
          key: 'page',
          kind: 'tool',
          text: '',
          toolName: 'generate_scene',
          toolState: 'done',
          toolArgs: { stageId: 'stage-1', order: 1 },
          sceneId: 'first',
        },
      ];
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    });

    it('opens the preview as soon as a new request is sent, before any tool call', async () => {
      await render();
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Explain' },
        { key: 'a', kind: 'assistant', text: 'Light bends because…', streaming: true },
      ];
      await render();
      await render();
      const pane = container?.querySelector('[data-testid="workspace-request-activity"]');
      expect(pane?.getAttribute('data-scene')).toBe('understanding');
      expect(pane?.getAttribute('aria-hidden')).toBeNull();
      expect(mocks.chatPaneProps?.fill).toBe(false);
    });

    it('gives the main column back to the conversation once the activity settles', async () => {
      await render();
      expect(mocks.chatPaneProps?.fill).toBe(true);
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Explain' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).not.toBeNull();
      // The fold closes the gap indicator when the answer arrives and the run ends.
      mocks.store.status = 'succeeded';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Explain' },
        { key: 'a', kind: 'assistant', text: 'Because…' },
      ];
      await render();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      expect(mocks.chatPaneProps?.fill).toBe(true);
    });

    /** The first request's tool call: the preview opens. */
    const toolCall = async () => {
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Explain' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
    };
    /** The run ends with an answer: the preview goes. */
    const answered = async () => {
      mocks.store.status = 'succeeded';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Explain' },
        { key: 'a', kind: 'assistant', text: 'Because…' },
      ];
      await render();
      await render();
    };
    /** The home composer creates session-1 on this page, and the pane follows. */
    // Not a React hook, despite its name.
    const atUrl = useRealHistory;
    const startFromHome = async () => {
      atUrl('/workspace');
      mocks.searchParams = new URLSearchParams();
      mocks.store.sessionId = null;
      await render();
      const onOpenSession = mocks.homeProps?.onOpenSession as (id: string) => void;
      await act(async () => onOpenSession('session-1'));
      mocks.searchParams = new URLSearchParams('session=session-1');
      mocks.store.sessionId = 'session-1';
      await render();
    };

    it('recomposes around the preview of a request started from home: folds the rail once', async () => {
      await startFromHome();
      // Home starts folded; the teacher has the rail open.
      if (mocks.railProps?.collapsed) {
        await act(async () => (mocks.railProps?.onToggleCollapsed as () => void)());
      }
      expect(mocks.railProps?.collapsed).toBe(false);
      await toolCall();
      expect(mocks.railProps?.collapsed).toBe(true);
      expect(mocks.chatPaneProps?.fill).toBe(false);
      expect(mocks.chatPaneProps?.width).toBe(400);
      // Reopening the rail by hand holds for the rest of this preview and is
      // never written as a folded preference.
      await act(async () => (mocks.railProps?.onToggleCollapsed as () => void)());
      expect(mocks.railProps?.collapsed).toBe(false);
      await render();
      expect(mocks.railProps?.collapsed).toBe(false);
      await act(async () => (mocks.railProps?.onToggleCollapsed as () => void)());
      expect(mocks.railProps?.collapsed).toBe(true);
      await answered();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      expect(mocks.railProps?.collapsed).toBe(false);
      expect(mocks.chatPaneProps?.fill).toBe(true);
      expect(localStorage.getItem('openmaic:workspace:nav-collapsed')).not.toBe('1');

      // The next request in the same conversation is not that moment: the rail stays.
      mocks.store.chat = [];
      await toolCall();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).not.toBeNull();
      expect(mocks.railProps?.collapsed).toBe(false);
    });

    it('leaves the rail alone for a preview in a conversation opened any other way', async () => {
      await render();
      expect(mocks.railProps?.collapsed).toBe(false);
      await toolCall();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).not.toBeNull();
      // The split still recomposes around the preview; only the rail is left be.
      expect(mocks.chatPaneProps?.fill).toBe(false);
      expect(mocks.railProps?.collapsed).toBe(false);
      await answered();
      expect(mocks.railProps?.collapsed).toBe(false);
    });

    const previewRun = async () => {
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Make a course' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
    };
    const previewPane = () =>
      container?.querySelector('[data-testid="workspace-request-activity"]') ?? null;

    it("is a regular right-pane tab with the course pane's seam, and closing it holds", async () => {
      await previewRun();
      const tab = previewPane()?.querySelector(
        '[data-testid="workspace-course-tab-request-preview"]',
      );
      expect(tab?.getAttribute('role')).toBe('tab');
      // The same draggable seam and remembered width the course pane gets.
      expect(mocks.chatPaneProps?.resizeHandle).toBeTruthy();
      expect(mocks.chatPaneProps?.fill).toBe(false);
      const close = previewPane()?.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-course-tab-close-request-preview"]',
      );
      await act(async () => close?.click());
      await render();
      expect(previewPane()).toBeNull();
      expect(mocks.chatPaneProps?.fill).toBe(true);
      // Remembered for this request: a reload does not bring it back.
      expect(JSON.parse(localStorage.getItem('openmaic:workspace:closed-preview') ?? '{}')).toEqual(
        {
          'session-1': 'u',
        },
      );
      await render();
      expect(previewPane()).toBeNull();
    });

    it('closes for its own request only: the next request opens it again, and fold only folds', async () => {
      await previewRun();
      const close = previewPane()?.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-course-tab-close-request-preview"]',
      );
      await act(async () => close?.click());
      await render();
      expect(previewPane()).toBeNull();
      // Later events of the same request do not bring it back.
      mocks.store.chat = [
        ...mocks.store.chat,
        { key: 't2', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      expect(previewPane()).toBeNull();
      // The next request starts fresh.
      mocks.store.chat = [
        ...mocks.store.chat,
        { key: 'u2', kind: 'user', text: 'Try again, shorter' },
        { key: 't3', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
      expect(previewPane()).not.toBeNull();
      expect(previewPane()?.getAttribute('aria-hidden')).toBeNull();
      // Folding hides the pane but keeps the tab and its run.
      await act(async () =>
        previewPane()
          ?.querySelector<HTMLButtonElement>('[data-testid="workspace-preview-fold"]')
          ?.click(),
      );
      await render();
      expect(previewPane()?.getAttribute('aria-hidden')).toBe('true');
    });

    it('opens for a new request whose agent looked through the library and is asking', async () => {
      // Every session row carries a stage id (a new one's is where its course
      // will be created); looking through the library does not make it one
      // working on existing courses.
      mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
      mocks.store.stageId = 'stage-1';
      mocks.store.status = 'succeeded';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Pictures and text' },
        { key: 'l', kind: 'tool', text: '', toolName: 'list_folder_stages', toolState: 'done' },
        {
          key: 'q',
          kind: 'question',
          text: 'Which grade is it for?',
          questionOptions: [{ id: 'a', label: 'Grade 5' }],
        },
      ];
      await render();
      await render();
      expect(previewPane()?.getAttribute('data-scene')).toBe('asking');
    });

    it('shows the course a conversation was started beside in an empty pane, never a preview', async () => {
      mocks.sessionRows = [
        { id: 'session-1', stageId: 'stage-1', updatedAt: 9, existingCourse: true },
      ];
      mocks.store.stageId = 'stage-1';
      mocks.store.existingCourse = true;
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Shorten the title of page 2' },
        { key: 'l', kind: 'tool', text: '', toolName: 'list_folder_stages', toolState: 'done' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
      expect(previewPane()).toBeNull();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      expect(mocks.routerPush).not.toHaveBeenCalled();
    });

    it('does not bring back the course of a conversation whose tab the user closed', async () => {
      mocks.store.existingCourse = true;
      mocks.store.stageId = 'stage-1';
      localStorage.setItem(
        COURSE_TABS_STORAGE_KEY,
        JSON.stringify({ courseIds: [], activeCourseId: null, closedCourseIds: ['stage-1'] }),
      );
      await render();
      await render();
      expect(window.location.search).toBe('?session=session-1');
    });

    it('waits for the session flag before deciding anything', async () => {
      mocks.store.existingCourse = null;
      mocks.store.stageId = 'stage-1';
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Make a course' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
      expect(previewPane()).toBeNull();
      expect(window.location.search).toBe('?session=session-1');
      mocks.store.existingCourse = false;
      await render();
      await render();
      expect(previewPane()?.getAttribute('data-scene')).toBe('researching');
    });

    it('is named like the conversation: its first request, then its title, never a follow-up', async () => {
      await previewRun();
      const name = () =>
        previewPane()
          ?.querySelector('[data-testid="workspace-course-tab-request-preview"]')
          ?.textContent?.trim();
      expect(name()).toBe('Make a course');
      // A follow-up is a new request, not a new name.
      mocks.store.chat = [
        ...mocks.store.chat,
        { key: 'a', kind: 'assistant', text: 'On it' },
        { key: 'u2', kind: 'user', text: 'Add a quiz' },
        { key: 't2', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      expect(name()).toBe('Make a course');
      // The generated title, live, as the rail and the chat header show it.
      mocks.store.sessionTitle = 'Light and lenses';
      await render();
      expect(name()).toBe('Light and lenses');
    });

    it('keeps a close to its own conversation when request keys collide', async () => {
      mocks.sessionRows = [
        { id: 'session-1', stageId: 'stage-1', updatedAt: 9 },
        { id: 'session-2', stageId: 'stage-2', updatedAt: 8 },
      ];
      await previewRun();
      const close = previewPane()?.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-course-tab-close-request-preview"]',
      );
      await act(async () => close?.click());
      await render();
      expect(previewPane()).toBeNull();
      // Another conversation whose request has the same per-session key.
      await act(async () => {
        History.prototype.replaceState.call(
          window.history,
          null,
          '',
          '/workspace?session=session-2',
        );
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      mocks.searchParams = new URLSearchParams('session=session-2');
      mocks.store.sessionId = 'session-2';
      await previewRun();
      expect(previewPane()).not.toBeNull();
      expect(previewPane()?.getAttribute('aria-hidden')).not.toBe('true');
    });

    it("folds with the pane's own fold, leaving the run and the tab", async () => {
      await previewRun();
      const fold = previewPane()?.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-preview-fold"]',
      );
      await act(async () => fold?.click());
      expect(previewPane()?.getAttribute('aria-hidden')).toBe('true');
      expect(mocks.chatPaneProps?.fill).toBe(true);
      expect(localStorage.getItem('openmaic:workspace:classroom-collapsed')).toBe('1');
    });

    it('never folds on its own: a request that ends without a page leaves the placeholder at rest', async () => {
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Why does light bend?' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
      const pane = () => container?.querySelector('[data-testid="workspace-request-activity"]');
      expect(pane()?.getAttribute('data-scene')).toBe('researching');
      mocks.store.status = 'succeeded';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Why does light bend?' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'done' },
        { key: 'a', kind: 'assistant', text: 'Because…' },
      ];
      await render();
      expect(pane()?.getAttribute('data-scene')).toBe('resting');
      // The next request of the conversation animates in the same tab.
      mocks.store.status = 'running';
      mocks.store.chat = [
        ...mocks.store.chat,
        { key: 'u2', kind: 'user', text: 'Make it a lesson' },
        { key: 'w', kind: 'waiting', text: '' },
      ];
      await render();
      // Sent, before any tool call: the request is being understood.
      expect(pane()?.getAttribute('data-scene')).toBe('understanding');
      mocks.store.chat = [
        ...mocks.store.chat.slice(0, -1),
        { key: 'cs', kind: 'tool', text: '', toolName: 'create_stage', toolState: 'running' },
      ];
      await render();
      expect(pane()?.getAttribute('data-scene')).toBe('assembling');
    });

    it('a conversation that only talks gets no placeholder', async () => {
      mocks.store.status = 'succeeded';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Hi' },
        { key: 'a', kind: 'assistant', text: 'Hello' },
      ];
      await render();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
    });

    describe('beside course tabs', () => {
      beforeEach(() => {
        useRealHistory('/workspace?session=session-1&course=stage-other');
        mocks.searchParams = new URLSearchParams('session=session-1&course=stage-other');
        mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
        mocks.courses = {
          ...mocks.courses!,
          classrooms: [classroom('stage-other'), { ...classroom('stage-1'), sceneCount: 0 }],
        };
      });
      const runWithTool = async () => {
        mocks.store.status = 'running';
        mocks.store.chat = [
          { key: 'u', kind: 'user', text: 'Make a course' },
          { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
        ];
        await render();
        await render();
      };
      const pane = () => container?.querySelector('[data-testid="workspace-request-activity"]');
      const browser = () =>
        mocks.classroomProps?.browser as {
          tabs: { id: string }[];
          activeCourseId: string;
          selectedTabId?: string;
          onActivateCourse: (id: string) => void;
          onCloseCourse: (id: string) => void;
        };

      it('joins the strip after the course tabs and takes focus when its request starts', async () => {
        await runWithTool();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        expect(browser().selectedTabId).toBe('request-preview');
        // Selection only: the classroom behind it keeps its real course.
        expect(browser().activeCourseId).toBe('stage-other');
        expect(mocks.classroomProps?.hidden).toBe(true);
        expect(pane()?.getAttribute('aria-hidden')).toBeNull();
      });

      it('hands an open question to the chat while a course tab is shown, and takes it back', async () => {
        const { useQuestionHost } = await import('@/lib/workbench/question-host');
        const { sessionScopedKey } = await import('@/lib/workbench/request-scope');
        useQuestionHost.getState().setAnswer(vi.fn(async () => true));
        mocks.store.status = 'succeeded';
        mocks.store.chat = [
          { key: 'u', kind: 'user', text: 'Make a course' },
          { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'done' },
          {
            key: 'q',
            kind: 'question',
            text: 'Who is it for?',
            questionOptions: [{ id: 'a', label: 'Students' }],
          },
        ];
        await render();
        await render();
        const hostedKey = sessionScopedKey(mocks.store.sessionId, 'q');
        expect(browser().selectedTabId).toBe('request-preview');
        // Selection only: the classroom behind it keeps its real course.
        expect(browser().activeCourseId).toBe('stage-other');
        expect(useQuestionHost.getState().previewKey).toBe(hostedKey);

        // A course tab in front: the preview's form is not on screen, so the chat answers.
        await act(async () => browser().onActivateCourse('stage-other'));
        await render();
        expect(pane()?.getAttribute('aria-hidden')).toBe('true');
        expect(useQuestionHost.getState().previewKey).toBeNull();
        expect(pane()?.querySelector('[data-testid="workbench-question-form"]')).toBeNull();

        // Back to the preview: it hosts the question again.
        await act(async () => browser().onActivateCourse('request-preview'));
        await render();
        expect(useQuestionHost.getState().previewKey).toBe(hostedKey);
        expect(pane()?.querySelector('[data-testid="workbench-question-form"]')).not.toBeNull();

        // Folded: hidden again, so the chat answers again.
        await act(async () =>
          pane()
            ?.querySelector<HTMLButtonElement>('[data-testid="workspace-preview-fold"]')
            ?.click(),
        );
        await render();
        expect(pane()?.getAttribute('aria-hidden')).toBe('true');
        expect(useQuestionHost.getState().previewKey).toBeNull();
        useQuestionHost.getState().setAnswer(null);
      });

      it('keeps the real course mounted behind the preview tab, untouched, and back again', async () => {
        await render();
        const mounts = mocks.classroomMounts;
        await runWithTool();
        expect(browser().selectedTabId).toBe('request-preview');
        expect(browser().activeCourseId).toBe('stage-other');
        expect(mocks.classroomMounts).toBe(mounts);
        // Nothing navigates by the sentinel.
        expect(window.location.search).toBe('?session=session-1&course=stage-other');
        await act(async () => browser().onActivateCourse('stage-other'));
        await render();
        expect(browser().selectedTabId).toBe('stage-other');
        expect(browser().activeCourseId).toBe('stage-other');
        expect(mocks.classroomMounts).toBe(mounts);
        expect(mocks.classroomProps?.hidden).toBe(false);
      });

      it('does not steal focus back on later events once a course tab was chosen', async () => {
        await runWithTool();
        await act(async () => browser().onActivateCourse('stage-other'));
        await render();
        expect(browser().activeCourseId).toBe('stage-other');
        expect(pane()?.getAttribute('aria-hidden')).toBe('true');
        mocks.store.chat = [
          ...mocks.store.chat,
          { key: 't2', kind: 'tool', text: '', toolName: 'create_stage', toolState: 'running' },
        ];
        await render();
        expect(browser().activeCourseId).toBe('stage-other');
        // Choosing it again shows it.
        await act(async () => browser().onActivateCourse('request-preview'));
        await render();
        expect(browser().selectedTabId).toBe('request-preview');
        // Selection only: the classroom behind it keeps its real course.
        expect(browser().activeCourseId).toBe('stage-other');
      });

      it('is replaced at its position by the conversation course at the first scene', async () => {
        mocks.store.status = 'running';
        mocks.store.chat = [
          { key: 'u', kind: 'user', text: 'Make a course' },
          {
            key: 'created',
            kind: 'tool',
            text: '',
            toolName: 'create_stage',
            toolState: 'done',
            toolDetails: { stageId: 'stage-1' },
          },
          { key: 'g', kind: 'tool', text: '', toolName: 'generate_scene', toolState: 'running' },
        ];
        await render();
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        mocks.store.stageLinkStageIds = ['stage-1'];
        await render();
        // The link alone opens nothing: a stage link names an empty shell.
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        // The first page is persisted: the preview tab becomes the course, in place.
        mocks.store.chat = [
          ...mocks.store.chat.slice(0, 2),
          {
            key: 'g',
            kind: 'tool',
            text: '',
            toolName: 'generate_scene',
            toolState: 'running',
            toolArgs: { stageId: 'stage-1', order: 1 },
            sceneId: 'first',
          },
        ];
        await render();
        await render();
        expect(window.location.search).toBe('?session=session-1&course=stage-1');
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'stage-1']);
        expect(pane()).toBeNull();
      });

      it('opens on the first search of a real research-then-build run of a new conversation', async () => {
        // A real session's event order (anonymised), here as a new
        // conversation with a course tab open: seventeen research calls
        // before create_stage.
        const frames = (
          await import('./fixtures/request-preview-beside-course-stream.json', {
            with: { type: 'json' },
          })
        ).default as [number, string, unknown][];
        const { createInitialSessionState, foldEvent } = await vi.importActual<
          typeof import('@/lib/workbench/session-store')
        >('@/lib/workbench/session-store');
        const foldUntil = (predicate: (type: string, data: unknown) => boolean) => {
          let folded: import('@/lib/workbench/session-store').WorkbenchFold =
            createInitialSessionState();
          for (const [index, [ts, type, data]] of frames.entries()) {
            folded = foldEvent(folded, { id: index + 1, ts: 1_000 + ts, attempt: 1, type, data });
            if (predicate(type, data)) break;
          }
          return folded;
        };
        mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-other', updatedAt: 9 }];
        const firstSearch = foldUntil(
          (type, data) =>
            type === 'tool_execution_start' &&
            (data as { toolName?: string }).toolName === 'web_search',
        );
        Object.assign(mocks.store, firstSearch, {
          existingCourse: false,
          sessionId: 'session-1',
          stageId: 'stage-other',
          status: 'running',
          replaying: false,
        });
        await render();
        await render();
        expect(pane()?.getAttribute('data-scene')).toBe('researching');
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        expect(browser().selectedTabId).toBe('request-preview');
        // Selection only: the classroom behind it keeps its real course.
        expect(browser().activeCourseId).toBe('stage-other');
        // Through to create_stage and its link: still the placeholder, no early tab.
        const linked = foldUntil((type) => type === 'stage_link');
        Object.assign(mocks.store, linked, {
          existingCourse: false,
          sessionId: 'session-1',
          stageId: 'stage-other',
          status: 'running',
          replaying: false,
        });
        await render();
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        expect(window.location.search).toBe('?session=session-1&course=stage-other');
      });

      it('waits for create_stage in the same real run when it was started beside the course', async () => {
        // The same run, from a conversation started beside the open course:
        // research about that course is working on it (no preview); the
        // course the run then creates is new, and gets the preview.
        const frames = (
          await import('./fixtures/request-preview-beside-course-stream.json', {
            with: { type: 'json' },
          })
        ).default as [number, string, unknown][];
        const { createInitialSessionState, foldEvent } = await vi.importActual<
          typeof import('@/lib/workbench/session-store')
        >('@/lib/workbench/session-store');
        const foldUntil = (predicate: (type: string, data: unknown) => boolean) => {
          let folded: import('@/lib/workbench/session-store').WorkbenchFold =
            createInitialSessionState();
          for (const [index, [ts, type, data]] of frames.entries()) {
            folded = foldEvent(folded, { id: index + 1, ts: 1_000 + ts, attempt: 1, type, data });
            if (predicate(type, data)) break;
          }
          return folded;
        };
        mocks.sessionRows = [
          { id: 'session-1', stageId: 'stage-other', updatedAt: 9, existingCourse: true },
        ];
        const at = (predicate: (type: string, data: unknown) => boolean) =>
          Object.assign(mocks.store, foldUntil(predicate), {
            existingCourse: true,
            sessionId: 'session-1',
            stageId: 'stage-other',
            status: 'running',
            replaying: false,
          });
        const toolStart = (name: string) => (type: string, data: unknown) =>
          type === 'tool_execution_start' && (data as { toolName?: string }).toolName === name;
        at(toolStart('web_search'));
        await render();
        await render();
        expect(pane()).toBeNull();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other']);
        at(toolStart('create_stage'));
        await render();
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        expect(browser().selectedTabId).toBe('request-preview');
        expect(window.location.search).toBe('?session=session-1&course=stage-other');
      });

      it('a conversation that works on the course it was started beside gets no placeholder', async () => {
        mocks.sessionRows = [
          { id: 'session-1', stageId: 'stage-other', updatedAt: 9, existingCourse: true },
        ];
        mocks.store.stageId = 'stage-other';
        mocks.store.existingCourse = true;
        mocks.store.status = 'running';
        mocks.store.chat = [
          { key: 'u', kind: 'user', text: 'Tighten page 2 of this course' },
          {
            key: 'r',
            kind: 'tool',
            text: '',
            toolName: 'read_stage',
            toolState: 'running',
            toolArgs: { stageId: 'stage-other' },
          },
        ];
        await render();
        await render();
        expect(pane()).toBeNull();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other']);
        expect(browser().activeCourseId).toBe('stage-other');
      });

      it('a conversation started beside a course that looks through existing courses gets none (real run)', async () => {
        // A real edit request beside an open course: the agent listed the
        // courses and asked which one, naming none.
        mocks.sessionRows = [
          { id: 'session-1', stageId: 'stage-other', updatedAt: 9, existingCourse: true },
        ];
        mocks.store.stageId = 'stage-other';
        mocks.store.existingCourse = true;
        mocks.store.status = 'succeeded';
        mocks.store.chat = [
          { key: 'u', kind: 'user', text: 'Shorten the title of page 2' },
          { key: 'l', kind: 'tool', text: '', toolName: 'list_folder_stages', toolState: 'done' },
          { key: 'q', kind: 'question', text: 'Which course do you mean?' },
        ];
        await render();
        await render();
        expect(pane()).toBeNull();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other']);
      });

      it('a conversation opened beside a course gets the placeholder once it creates its own', async () => {
        // Started beside the open course, which has scenes.
        mocks.sessionRows = [
          { id: 'session-1', stageId: 'stage-other', updatedAt: 9, existingCourse: true },
        ];
        mocks.store.stageId = 'stage-other';
        mocks.store.existingCourse = true;
        vi.mocked(fetch).mockImplementation(
          async (input) =>
            ({
              ok: true,
              status: 200,
              json: async () =>
                isSnapshotRead(String(input))
                  ? snapshotBody({ rev: 1, scenes: [] })
                  : scenesBody([]),
            }) as Response,
        );
        mocks.store.status = 'running';
        mocks.store.chat = [
          { key: 'u', kind: 'user', text: 'Make a new course' },
          { key: 'cs', kind: 'tool', text: '', toolName: 'create_stage', toolState: 'running' },
        ];
        await render();
        // The new course's link lands while create_stage is still running.
        mocks.store.stageLinkStageIds = ['stage-1'];
        await render();
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
        expect(window.location.search).toBe('?session=session-1&course=stage-other');
      });

      it('closing it is remembered for the request, across a reload', async () => {
        await runWithTool();
        await act(async () => browser().onCloseCourse('request-preview'));
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other']);
        await act(async () => root?.unmount());
        root = null;
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other']);
        expect(pane()).toBeNull();
      });

      it('restores itself after a reload while its request runs', async () => {
        await runWithTool();
        await act(async () => root?.unmount());
        root = null;
        await render();
        await render();
        expect(browser().tabs.map((tab) => tab.id)).toEqual(['stage-other', 'request-preview']);
      });
    });

    it('waits on the open plan question before any scene exists, until it is answered', async () => {
      const question: ChatNode = {
        key: 'q',
        kind: 'question',
        text: 'Shall I build this plan?',
        questionOptions: [{ id: 'yes', label: 'Go ahead' }],
      };
      mocks.store.status = 'succeeded';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Make a course' },
        { key: 'a', kind: 'assistant', text: 'Plan:\n1. Light\n2. Refraction\n3. Quiz' },
        question,
      ];
      // The conversation publishes its answer path; the preview answers through it.
      const { useQuestionHost } = await import('@/lib/workbench/question-host');
      const { sessionScopedKey } = await import('@/lib/workbench/request-scope');
      const answer = vi.fn(async () => true);
      useQuestionHost.getState().setAnswer(answer);
      await render();
      const pane = container?.querySelector('[data-testid="workspace-request-activity"]');
      expect(pane).not.toBeNull();
      expect(pane?.getAttribute('data-scene')).toBe('asking');
      // The question as the card's title and the conversation's own answer form
      // below it. The reply stays in the conversation; only `details` would
      // add a block here.
      const title = pane?.querySelector('[data-testid="request-preview-title"]');
      expect(title?.textContent).toContain('Shall I build this plan?');
      expect(pane?.querySelector('[data-testid="request-preview-plan"]')).toBeNull();
      const form = pane?.querySelector('[data-testid="workbench-question-form"]');
      expect(form?.textContent).toContain('Go ahead');
      expect(useQuestionHost.getState().previewKey).toBe(
        sessionScopedKey(mocks.store.sessionId, 'q'),
      );

      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Make a course' },
        { key: 'a', kind: 'assistant', text: 'Plan: 1. Light 2. Quiz' },
        { ...question, questionAnswered: true },
        { key: 'u2', kind: 'user', text: 'Go ahead' },
      ];
      await render();
      // Answered: the form goes, and the placeholder rests until the next run.
      const resting = container?.querySelector('[data-testid="workspace-request-activity"]');
      expect(resting?.getAttribute('data-scene')).toBe('resting');
      expect(useQuestionHost.getState().previewKey).toBeNull();
      useQuestionHost.getState().setAnswer(null);
    });

    it.each(['existing-course', 'generated'] as const)(
      'adds no panel once this conversation has its course (%s)',
      async (how) => {
        // Started beside a course: the session's own flag says so.
        if (how === 'existing-course') mocks.store.existingCourse = true;
        // An earlier request persisted a page: the stream's checkpointed card
        // is the fact, whatever the list row still says about its scenes.
        if (how === 'generated') {
          mocks.courses = {
            ...mocks.courses!,
            classrooms: [{ ...classroom('stage-1'), sceneCount: 0 }],
          };
          mocks.store.stageLinkStageIds = ['stage-1'];
          mocks.store.replayedStageLinkCount = 1;
        }
        mocks.store.status = 'running';
        mocks.store.chat = [
          ...(how === 'generated'
            ? ([
                { key: 'u0', kind: 'user', text: 'Make a course' },
                {
                  key: 'scene',
                  kind: 'tool',
                  text: '',
                  toolName: 'generate_scene',
                  toolState: 'done',
                  sceneId: 'first',
                },
              ] as ChatNode[])
            : []),
          { key: 'u', kind: 'user', text: 'A follow-up question' },
          { key: 'l', kind: 'tool', text: '', toolName: 'list_folder_stages', toolState: 'done' },
          { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
        ];
        await render();
        expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
        expect(mocks.chatPaneProps?.fill).toBe(true);
        expect(window.location.search).toBe('?session=session-1');
      },
    );

    it('a course the conversation is only bound to as context does not keep the placeholder away', async () => {
      // Started beside an open course: bound to it, which has scenes, but no
      // call of this conversation has worked on it.
      mocks.store.stageId = 'stage-1';
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Research a hot topic and build a lesson' },
        { key: 't', kind: 'tool', text: '', toolName: 'web_search', toolState: 'running' },
      ];
      await render();
      await render();
      const pane = container?.querySelector('[data-testid="workspace-request-activity"]');
      expect(pane?.getAttribute('data-scene')).toBe('researching');
    });

    it("does not bring the panel back after this request's course was handed off and closed", async () => {
      mocks.store.status = 'running';
      mocks.store.chat = [
        { key: 'u', kind: 'user', text: 'Make a course' },
        {
          key: 'created',
          kind: 'tool',
          text: '',
          toolName: 'create_stage',
          toolState: 'done',
          toolDetails: { stageId: 'stage-1' },
        },
        { key: 'scene', kind: 'tool', text: '', toolName: 'generate_scene', toolState: 'running' },
      ];
      await render();
      mocks.store.stageLinkStageIds = ['stage-1'];
      // Its first page is persisted: the preview becomes the course.
      mocks.store.chat = [
        ...mocks.store.chat.slice(0, 2),
        {
          key: 'scene',
          kind: 'tool',
          text: '',
          toolName: 'generate_scene',
          toolState: 'running',
          toolArgs: { stageId: 'stage-1', order: 1 },
          sceneId: 'first',
        },
      ];
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');
      const browser = mocks.classroomProps?.browser as { onCloseCourse: (id: string) => void };
      await act(async () => browser.onCloseCourse('stage-1'));
      await render();
      expect(window.location.search).toBe('?session=session-1');
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
    });

    it('does not revive the panel after a refresh once the handed-off course was closed', async () => {
      const { createInitialSessionState, foldEvent } = await vi.importActual<
        typeof import('@/lib/workbench/session-store')
      >('@/lib/workbench/session-store');
      let folded: import('@/lib/workbench/session-store').WorkbenchFold =
        createInitialSessionState();
      let id = 0;
      const event = (type: string, data: unknown = {}) => {
        folded = foldEvent(folded, { id: ++id, ts: id, attempt: 1, type, data });
      };
      event('session_start', { prompt: 'Make a course' });
      event('tool_execution_start', { toolCallId: 'create', toolName: 'create_stage', args: {} });
      event('stage_link', { stageId: 'stage-1' });
      event('tool_execution_end', {
        toolCallId: 'create',
        toolName: 'create_stage',
        result: { content: [], details: { stageId: 'stage-1' } },
      });
      event('tool_execution_start', { toolCallId: 'page', toolName: 'generate_scene', args: {} });
      event('checkpoint', { stageId: 'stage-1', order: 0, sceneId: 'first' });
      Object.assign(mocks.store, folded, {
        existingCourse: false,
        sessionId: 'session-1',
        replaying: false,
        replayedStageLinkCount: 1,
      });
      // The tab was opened by the handoff and closed by the user before the
      // refresh; a session-only URL restores no tabs, only this memory.
      localStorage.setItem(
        COURSE_TABS_STORAGE_KEY,
        JSON.stringify({ courseIds: [], activeCourseId: null, closedCourseIds: ['stage-1'] }),
      );
      await render();
      expect(window.location.search).toBe('?session=session-1');
      expect(mocks.routerPush).not.toHaveBeenCalled();
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
    });

    it("gives a later request's new course the preview, then its tab at its first page", async () => {
      mocks.courses = {
        ...mocks.courses!,
        classrooms: [classroom('stage-1'), { ...classroom('stage-2'), sceneCount: 0 }],
      };
      mocks.store.status = 'running';
      mocks.store.stageLinkStageIds = ['stage-1'];
      mocks.store.replayedStageLinkCount = 1;
      const earlier: ChatNode[] = [
        { key: 'u1', kind: 'user', text: 'Make a course' },
        {
          key: 'c1',
          kind: 'tool',
          text: '',
          toolName: 'create_stage',
          toolState: 'done',
          toolDetails: { stageId: 'stage-1' },
        },
        {
          key: 'p1',
          kind: 'tool',
          text: '',
          toolName: 'generate_scene',
          toolState: 'done',
          toolArgs: { stageId: 'stage-1', order: 1 },
          sceneId: 'first-1',
        },
      ];
      await render();
      vi.mocked(fetch).mockClear();
      mocks.store.stageLinkStageIds = ['stage-1', 'stage-2'];
      mocks.store.chat = [
        ...earlier,
        { key: 'u', kind: 'user', text: 'Make a second course' },
        {
          key: 'created',
          kind: 'tool',
          text: '',
          toolName: 'create_stage',
          toolState: 'done',
          toolDetails: { stageId: 'stage-2' },
        },
      ];
      await render();
      await render();
      // A new course in the making: the preview, and no early tab on its link.
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).not.toBeNull();
      expect(window.location.search).toBe('?session=session-1');
      mocks.store.chat = [
        ...mocks.store.chat,
        {
          key: 'p2',
          kind: 'tool',
          text: '',
          toolName: 'generate_scene',
          toolState: 'running',
          toolArgs: { stageId: 'stage-2', order: 1 },
          sceneId: 'first-2',
        },
      ];
      await render();
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-2');
      expect(container?.querySelector('[data-testid="workspace-request-activity"]')).toBeNull();
      expect(
        vi.mocked(fetch).mock.calls.filter(([url]) => isSnapshotRead(String(url))),
      ).toHaveLength(0);
    });

    it('does not reopen an agent-created course after Back without the page either', async () => {
      vi.mocked(fetch).mockImplementation(
        async (input) =>
          ({
            ok: true,
            status: 200,
            json: async () =>
              isSnapshotRead(String(input))
                ? snapshotBody({ rev: 1, scenes: [{ id: 'first', order: 0, rev: 1 }] })
                : scenesBody([{ id: 'first', stageId: 'stage-1' }]),
          }) as Response,
      );
      await render();
      mocks.store.stageLinkStageIds = ['stage-1'];
      await render();
      expect(window.location.search).toBe('?session=session-1&course=stage-1');

      await travel('back');
      expect(window.location.search).toBe('?session=session-1');
      expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    });
  });

  it('closes only the deleted course when its deletion completes after other tabs opened', async () => {
    mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
    mocks.store.sessionId = 'session-1';
    mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
    const pending = deferred<boolean>();
    mocks.courses = {
      ...mocks.courses!,
      classrooms: [classroom('stage-1'), classroom('stage-2')],
      deleteCourse: vi.fn(() => pending.promise),
    };
    await render();
    const page = await openMyCourses();
    let completed!: Promise<void>;
    await act(async () => {
      completed = (page.onDeleteCourse as (id: string) => Promise<void>)('stage-1');
    });
    await act(async () =>
      (mocks.coursesPageProps!.onOpenCourse as (id: string) => void)('stage-2'),
    );
    await openLibrary();
    const navigations = mocks.routerPush.mock.calls.length + mocks.routerReplace.mock.calls.length;

    await act(async () => {
      pending.resolve(true);
      await completed;
    });

    const browser = mocks.classroomProps?.browser as {
      tabs: readonly { id: string }[];
      activeCourseId: string;
    };
    expect(browser.tabs.map((tab) => tab.id)).toEqual(['stage-2']);
    expect(browser.activeCourseId).toBe('stage-2');
    expect(JSON.parse(localStorage.getItem(COURSE_TABS_STORAGE_KEY)!).courseIds).toEqual([
      'stage-2',
    ]);
    // stage-2 stays open under the page: nothing navigated.
    expect(mocks.routerPush.mock.calls.length + mocks.routerReplace.mock.calls.length).toBe(
      navigations,
    );
    expect(libraryShown()).toBe(true);
    expect(container?.querySelector('[data-testid="classroom-pane"]')).not.toBeNull();
  });

  describe('chatting with a material from the page', () => {
    const lesson = {
      materialId: 'src-lesson',
      name: 'lesson.pdf',
      bytes: 3,
      mimeType: 'application/pdf',
      extractionStatus: 'done' as const,
    };
    const chatWith = async () => {
      const onChat = mocks.libraryProps?.onChatWithMaterial as (material: unknown) => void;
      expect(onChat).toBeTypeOf('function');
      await act(async () => onChat(lesson));
    };
    const seedOf = (props: Record<string, unknown> | null) =>
      props?.materialSeed as { key: number; material: unknown; target: unknown } | null | undefined;

    it('hands it to the home composer when no classroom is open, and its own navigation keeps it', async () => {
      mocks.searchParams = new URLSearchParams('session=session-1');
      mocks.store.sessionId = 'session-1';
      mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
      await render();
      await openLibrary();
      await chatWith();

      expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace');
      expect(libraryShown()).toBe(false);
      // The new conversation the hand-over itself started did not drop it.
      const seed = seedOf(mocks.homeProps);
      expect(seed).toMatchObject({ material: lesson, target: { kind: 'home' } });

      const consume = mocks.homeProps?.onMaterialSeedConsumed as (key: number) => void;
      await act(async () => consume(seed!.key));
      expect(seedOf(mocks.homeProps)).toBeNull();
    });

    it('hands it to the new conversation beside the open classroom', async () => {
      mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
      mocks.store.sessionId = 'session-1';
      mocks.sessionRows = [{ id: 'session-1', stageId: 'stage-1', updatedAt: 9 }];
      await render();
      await openLibrary();
      await chatWith();

      expect(mocks.routerPush).toHaveBeenLastCalledWith('/workspace?course=stage-1');
      expect(seedOf(mocks.chatPaneProps)).toMatchObject({
        material: lesson,
        target: { kind: 'chat', ownerKey: 'draft:stage-1' },
      });
    });

    it('drops the hand-over once the teacher goes somewhere else', async () => {
      mocks.searchParams = new URLSearchParams('session=session-1&course=stage-1');
      mocks.store.sessionId = 'session-1';
      mocks.sessionRows = [
        { id: 'session-1', stageId: 'stage-1', updatedAt: 9 },
        { id: 'session-2', stageId: 'stage-1', updatedAt: 8 },
      ];
      await render();
      await openLibrary();
      await chatWith();
      expect(seedOf(mocks.chatPaneProps)).not.toBeNull();

      await act(async () => (mocks.railProps?.onOpenSession as (id: string) => void)('session-2'));
      expect(seedOf(mocks.chatPaneProps)).toBeNull();
    });

    it('drops the hand-over on browser Back, so Forward cannot bring it back', async () => {
      vi.mocked(window.history.pushState).mockImplementation((state, unused, next) => {
        History.prototype.pushState.call(window.history, state, unused, next);
        mocks.routerPush(String(next));
      });
      vi.mocked(window.history.replaceState).mockImplementation((state, unused, next) => {
        History.prototype.replaceState.call(window.history, state, unused, next);
        mocks.routerReplace(String(next));
      });
      History.prototype.replaceState.call(window.history, null, '', '/workspace');
      const travel = (direction: 'back' | 'forward') =>
        act(async () => {
          const popped = new Promise<void>((resolve) =>
            window.addEventListener('popstate', () => resolve(), { once: true }),
          );
          window.history[direction]();
          await popped;
        });
      mocks.searchParams = new URLSearchParams();
      await render();
      await openLibrary();
      await chatWith();
      expect(seedOf(mocks.homeProps)).toMatchObject({ target: { kind: 'home' } });

      await travel('back');
      expect(window.location.search).toBe('?view=library');
      await travel('forward');
      expect(window.location.search).toBe('');
      expect(seedOf(mocks.homeProps)).toBeNull();
    });

    it.each(['activate', 'close'] as const)(
      'drops the hand-over when the teacher acts on a classroom tab (%s)',
      async (action) => {
        mocks.courses = {
          ...mocks.courses!,
          classrooms: [classroom('stage-1'), classroom('stage-2')],
        };
        localStorage.setItem(
          COURSE_TABS_STORAGE_KEY,
          JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-1' }),
        );
        mocks.searchParams = new URLSearchParams('course=stage-1');
        await render();
        await openLibrary();
        await chatWith();
        expect(seedOf(mocks.chatPaneProps)).toMatchObject({
          target: { kind: 'chat', ownerKey: 'draft:stage-1' },
        });
        const browser = mocks.classroomProps?.browser as {
          onActivateCourse: (id: string) => void;
          onCloseCourse: (id: string) => void;
        };
        await act(async () =>
          action === 'activate'
            ? browser.onActivateCourse('stage-2')
            : browser.onCloseCourse('stage-2'),
        );
        expect(seedOf(mocks.chatPaneProps)).toBeNull();
      },
    );

    it('keeps the hand-over when a deletion confirmed in the background closes a tab', async () => {
      const pending = deferred<boolean>();
      mocks.courses = {
        ...mocks.courses!,
        classrooms: [classroom('stage-1'), classroom('stage-2')],
        deleteCourse: vi.fn(() => pending.promise),
      };
      localStorage.setItem(
        COURSE_TABS_STORAGE_KEY,
        JSON.stringify({ courseIds: ['stage-1', 'stage-2'], activeCourseId: 'stage-1' }),
      );
      mocks.searchParams = new URLSearchParams('course=stage-1');
      await render();
      const page = await openMyCourses();
      let deleted!: Promise<void>;
      await act(async () => {
        deleted = (page.onDeleteCourse as (id: string) => Promise<void>)('stage-2');
      });
      await openLibrary();
      await chatWith();
      const seed = seedOf(mocks.chatPaneProps);
      expect(seed).toMatchObject({ target: { kind: 'chat', ownerKey: 'draft:stage-1' } });

      await act(async () => {
        pending.resolve(true);
        await deleted;
      });
      const browser = mocks.classroomProps?.browser as { tabs: readonly { id: string }[] };
      expect(browser.tabs.map((tab) => tab.id)).toEqual(['stage-1']);
      expect(seedOf(mocks.chatPaneProps)?.key).toBe(seed!.key);
    });

    it('leaves a newer hand-over alone when an older key is reported', async () => {
      mocks.searchParams = new URLSearchParams();
      await render();
      await openLibrary();
      await chatWith();
      const first = seedOf(mocks.homeProps)!.key;
      await openLibrary();
      await chatWith();
      const second = seedOf(mocks.homeProps)!.key;
      expect(second).not.toBe(first);

      const consume = mocks.homeProps?.onMaterialSeedConsumed as (key: number) => void;
      await act(async () => consume(first));
      expect(seedOf(mocks.homeProps)?.key).toBe(second);
    });
  });
});
