'use client';

/**
 * Host extension slots for the workspace shell.
 *
 * The shell's rail, account block and home are generic: what the product ships
 * upstream is the complete set of built-in destinations and settings, and a
 * deployment that needs more (its own pages, account details, a notice) adds
 * them here instead of editing the shell. Everything is optional and the
 * default is empty, so a deployment that provides nothing renders exactly the
 * upstream shell.
 *
 * Provide the slots once, high in the tree (the root layout already mounts an
 * empty provider; replace it, or nest another one inside it):
 *
 * ```tsx
 * <WorkbenchShellExtensionsProvider
 *   value={{
 *     navItems: [{ id: 'gallery', label: 'Gallery', icon: Images, render: () => <Gallery /> }],
 *     accountMenuItems: [{ id: 'billing', label: 'Billing', icon: CreditCard, href: '/billing' }],
 *     accountSummary: <span>120 credits</span>,
 *     accountBadge: hasUnread,
 *   }}
 * >
 *   {children}
 * </WorkbenchShellExtensionsProvider>
 * ```
 *
 * Nested providers merge: lists are concatenated (outer first) and single
 * values from the innermost provider win, so separate features can each add
 * their own entries.
 */

import { createContext, useContext, useMemo, type ComponentType, type ReactNode } from 'react';
import { I18nOverridesProvider } from '@/lib/hooks/use-i18n';
import type { MaterialSeed } from '@/components/workbench/compose-extras';
import { classroomHref } from './course-read-only';
import {
  isWorkspaceViewId,
  WORKSPACE_COURSES_VIEW,
  WORKSPACE_LIBRARY_VIEW,
  WORKSPACE_MY_VIEW,
} from './workspace-panes';

export interface WorkbenchShellPageContext {
  /** Switch pages without leaving the mounted workspace. */
  readonly openView: (view: string) => void;
  /** The library can hand a source to the page replacing the launch composer. */
  readonly materialSeed?: MaterialSeed | null;
  readonly onMaterialSeedConsumed?: (key: number) => void;
}

/** An icon component, such as one from `lucide-react`. */
export type WorkbenchShellIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;

/**
 * A destination in the rail's primary navigation, rendered after the
 * built-in ones (in the folded rail too, as an icon).
 *
 * Exactly one of `render`, `href` or `onSelect` decides what selecting it
 * does: `render` opens a page in the main area (addressable as
 * `/workspace?view=<id>`, so `id` must be lowercase letters, digits and
 * dashes), `href` navigates (a new tab when `external`), and `onSelect` runs.
 */
export interface WorkbenchShellNavItem {
  readonly id: string;
  readonly label: string;
  readonly icon: WorkbenchShellIcon;
  readonly render?: (page: WorkbenchShellPageContext) => ReactNode;
  readonly href?: string;
  readonly external?: boolean;
  readonly onSelect?: () => void;
  /** A short tag at the row's end, such as "New". Hidden in the folded rail. */
  readonly tag?: string;
  /**
   * On a phone, also show this item in the home page's bottom bar, between
   * Home and My. The rail and its phone sheet list it either way.
   */
  readonly phoneTab?: boolean;
}

/** An entry in a menu: the account menu, in its own group above the settings, or a folder's. */
export interface WorkbenchShellMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: WorkbenchShellIcon;
  readonly href?: string;
  readonly external?: boolean;
  readonly onSelect?: () => void;
  /** Right-aligned detail, such as a count or a status. */
  readonly trailing?: ReactNode;
}

/** An open course, as `courseActions` is given it. */
export interface WorkbenchShellCourse {
  readonly id: string;
  readonly name: string;
}

/**
 * The host's icon button in the header of an open course. The header draws it
 * like its own icon buttons, just before the More menu. Selecting it runs
 * `onSelect`, or opens `panel` in a popover under it.
 */
export interface WorkbenchShellCourseAction {
  readonly id: string;
  /** Its accessible name, and its tooltip when there is no `tooltip`. */
  readonly label: string;
  readonly icon: WorkbenchShellIcon;
  readonly disabled?: boolean;
  /** The tooltip, such as why it is disabled. */
  readonly tooltip?: string;
  readonly onSelect?: () => void;
  /** What the popover shows. `close` closes it. */
  readonly panel?: (close: () => void) => ReactNode;
}

/** What a host adds to the header of an open course. */
export interface WorkbenchShellCourseActions {
  /** One icon button, just before the More menu. */
  readonly primary?: WorkbenchShellCourseAction;
  /** Entries in their own group at the end of the More menu. */
  readonly menuItems?: readonly WorkbenchShellMenuItem[];
}

/** A folder in My courses, as `folderMenuItems` is given it. */
export interface WorkbenchShellFolder {
  readonly id: string;
  readonly name: string;
  readonly courseCount: number;
}

/** A card of the host's in My courses, which opens in place as a folder does. */
export interface WorkbenchShellCoursesItem {
  readonly id: string;
  /** Beside the way back to all courses while the item is open. */
  readonly name: string;
  /** One cell of the grid. `open` shows `render` in place of the list. */
  readonly card: (open: () => void) => ReactNode;
  readonly render: () => ReactNode;
}

/**
 * Who is using the shell, for deployments with accounts. Without it the
 * account block shows the local learner profile (name and avatar), which is
 * all a single-owner deployment has.
 */
export interface WorkbenchShellIdentity {
  /** False shows the sign-in entry instead of a name. */
  readonly signedIn: boolean;
  readonly name?: string;
  /** An image URL; the initial of `name` is used without one. */
  readonly avatarUrl?: string;
  /** A second line under the name in the menu header, such as an email. */
  readonly detail?: string;
  /** Shown while signed out. */
  readonly signIn?: {
    readonly label?: string;
    readonly onSelect: () => void;
    /** Sign in to start or resume a project. Defaults to the account action. */
    readonly onProjectStart?: () => void;
    /** A short line under the sign-in button. */
    readonly hint?: ReactNode;
  };
  /** Shown while signed in, as the menu's last entry. */
  readonly onSignOut?: () => void;
  /**
   * Keep the name and picture editor in the account menu. What it saves is shown
   * for a `name` or `avatarUrl` left out here.
   */
  readonly profileEditable?: boolean;
}

/**
 * A built-in entry a host can hide: the settings, the knowledge base, the
 * documentation link, the GitHub links, the project page type of an outline, and
 * the About dialog and the beginner's guide of the account menu.
 */
export type WorkbenchShellEntry =
  | 'settings'
  | 'library'
  | 'docs'
  | 'github'
  | 'projects'
  | 'about'
  | 'guide';

/** A finished reply of the agent, as `messageActions` is given it. */
export interface WorkbenchShellMessage {
  /** Unique within the conversation, and the same after a reload. */
  readonly id: string;
  readonly text: string;
}

/** Host content on the classic home. Every place is empty by default. */
export interface ClassicHomeExtensions {
  /** Fixed at the top left, such as a link to the host's site. Not on phones. */
  readonly corner?: ReactNode;
  /** In the top tools, after the theme, such as a balance. */
  readonly tools?: ReactNode;
  /** At the end of the logo. */
  readonly badge?: ReactNode;
  /** In place of the footer line. Phones have no footer. */
  readonly footer?: ReactNode;
}

export interface WorkbenchShellExtensions {
  /**
   * Built-in entries to leave out. Only the buttons, links and menu items go: it
   * is not a permission, and what they lead to still answers by address or API.
   */
  readonly hidden?: readonly WorkbenchShellEntry[];
  /**
   * Mirror pane changes at the current pathname instead of /workspace.
   * Only pane parameters are written. The host must accept direct visits to
   * that path, including reloads with session, course or view parameters.
   */
  readonly preservePathname?: boolean;
  /**
   * Build a root-relative route for a standalone classroom. Courses shown
   * in a workspace pane and runs awaiting an outline keep their usual flow.
   * Encode the course id and any source identifiers in the route so a fresh
   * visit can restore the correct workspace view.
   */
  readonly classroomHref?: (courseId: string) => string;
  /**
   * Root-relative workspace destination for the standalone classroom's back
   * control. Provide this on the classroom route itself, including on reload.
   * Build it from known destinations, never from a raw return URL.
   */
  readonly classroomExitHref?: string;
  /**
   * Registered landing page for a blank workspace and the home link. Requires
   * a valid newSessionView so replacing home never removes the only composer.
   */
  readonly homeView?: string;
  /**
   * Use this rendered nav item for global creation (including search and the
   * keyboard shortcut). Receives library handovers via the page context.
   * This replaces the default creation button and its first-run walkthrough.
   * In-course editing stays contextual.
   */
  readonly newSessionView?: string;
  /**
   * Asked before My courses or the classic home moves a course to another folder,
   * or out of its folder (`folder` is then absent). `false` leaves it where it is, and so does
   * a rejection. Not asked for a folder created for the course.
   */
  readonly beforeMoveCourse?: (
    course: { readonly id: string; readonly name: string },
    folder?: { readonly id: string; readonly name: string },
  ) => boolean | Promise<boolean>;
  /** In the menu of a folder in My courses, above its delete entry. */
  readonly folderMenuItems?: (folder: WorkbenchShellFolder) => readonly WorkbenchShellMenuItem[];
  /**
   * Cards at the top level of My courses, after the pinned ones. They are not
   * searched, sorted, pinned or dragged.
   */
  readonly coursesItems?: readonly WorkbenchShellCoursesItem[];
  readonly navItems?: readonly WorkbenchShellNavItem[];
  readonly accountMenuItems?: readonly WorkbenchShellMenuItem[];
  /** A line in the account block and the account menu header (a balance, a plan). */
  readonly accountSummary?: ReactNode;
  /** An unread dot on the avatar, for something waiting in the account menu. */
  readonly accountBadge?: boolean;
  readonly identity?: WorkbenchShellIdentity;
  /** Above the account block; `mini` in the folded rail, which is an icon wide. */
  readonly railFooter?: (mini: boolean) => ReactNode;
  /** Content under the home composer, such as a featured-course strip. */
  readonly homeSection?: ReactNode;
  /** Under the composer of the home page, and above it in conversations. */
  readonly composerNotice?: ReactNode;
  /**
   * Take a course your library provider added off the learner's list. Offered in
   * the menu of such a course; the list is read again once it resolves.
   */
  readonly onRemoveCourse?: (courseId: string) => Promise<void>;
  /** Content on the classic home, the home page while the workspace is off. */
  readonly classicHome?: ClassicHomeExtensions;
  /**
   * The host's button and More menu entries in the header of an open course, on
   * the standalone classroom page and in the workspace. The header draws them,
   * so they match its own controls. On a phone at the start of the row a tap on
   * the page brings up, after `sceneActions`. Called while rendering: read live
   * state in the component that provides the slots, so a change renders again.
   */
  readonly courseActions?: (
    course: WorkbenchShellCourse,
  ) => WorkbenchShellCourseActions | null | undefined;
  /**
   * Beside the page number while a course is shown, for the page on screen. On a
   * phone at the start of the row a tap on the page brings up, or in the bar
   * above a quiz.
   */
  readonly sceneActions?: (courseId: string, sceneId: string) => ReactNode;
  /** In the card at the end of a course, above its buttons. */
  readonly courseEndSection?: (courseId: string) => ReactNode;
  /** Under the last text of each finished reply in a workspace conversation. */
  readonly messageActions?: (sessionId: string, message: WorkbenchShellMessage) => ReactNode;
  /**
   * Beside the sentence of a failure that has an error code: a refused message or
   * generation, a failed page, a failed run. Return nothing for other codes.
   * `retry` does what failed again; absent where the page itself offers no retry.
   */
  readonly errorAction?: (code: string, retry?: () => void) => ReactNode;
  /**
   * The guide course seeded into every owner's library the first time it
   * loads (see `lib/workbench/guide-course.ts`). `false` seeds nothing (and
   * the first-run tour leaves out its steps); `{ src }` seeds other documents,
   * `{locale}` in the URL standing for `zh` or `en` (English is the fallback).
   * Unset seeds the bundled course.
   */
  readonly guideCourse?: false | WorkbenchGuideCourse;
}

export interface WorkbenchGuideCourse {
  /** A URL template, such as `/my-guide/{locale}.json`, in the persisted document format. */
  readonly src: string;
}

const EMPTY: WorkbenchShellExtensions = {};

const WorkbenchShellExtensionsContext = createContext<WorkbenchShellExtensions>(EMPTY);

/** Merge an inner provider's slots into the outer ones (see the module comment). */
export function mergeWorkbenchShellExtensions(
  outer: WorkbenchShellExtensions,
  inner: WorkbenchShellExtensions,
): WorkbenchShellExtensions {
  return {
    hidden: [...(outer.hidden ?? []), ...(inner.hidden ?? [])],
    preservePathname: inner.preservePathname ?? outer.preservePathname,
    classroomHref: inner.classroomHref ?? outer.classroomHref,
    classroomExitHref: inner.classroomExitHref ?? outer.classroomExitHref,
    homeView: inner.homeView ?? outer.homeView,
    newSessionView: inner.newSessionView ?? outer.newSessionView,
    beforeMoveCourse: inner.beforeMoveCourse ?? outer.beforeMoveCourse,
    folderMenuItems: inner.folderMenuItems ?? outer.folderMenuItems,
    coursesItems: [...(outer.coursesItems ?? []), ...(inner.coursesItems ?? [])],
    navItems: [...(outer.navItems ?? []), ...(inner.navItems ?? [])],
    accountMenuItems: [...(outer.accountMenuItems ?? []), ...(inner.accountMenuItems ?? [])],
    accountSummary: inner.accountSummary ?? outer.accountSummary,
    accountBadge: inner.accountBadge ?? outer.accountBadge,
    identity: inner.identity ?? outer.identity,
    railFooter: inner.railFooter ?? outer.railFooter,
    homeSection: inner.homeSection ?? outer.homeSection,
    composerNotice: inner.composerNotice ?? outer.composerNotice,
    onRemoveCourse: inner.onRemoveCourse ?? outer.onRemoveCourse,
    courseActions: inner.courseActions ?? outer.courseActions,
    sceneActions: inner.sceneActions ?? outer.sceneActions,
    courseEndSection: inner.courseEndSection ?? outer.courseEndSection,
    messageActions: inner.messageActions ?? outer.messageActions,
    errorAction: inner.errorAction ?? outer.errorAction,
    classicHome: inner.classicHome ?? outer.classicHome,
    guideCourse: inner.guideCourse ?? outer.guideCourse,
  };
}

// Only replace guidance that sends the reader to the hidden settings page.
const hiddenSettingsCopy = {
  'errors.MISSING_API_KEY': 'common.askAdmin',
  'errors.MODEL_CONFIG_INVALID': 'common.askAdmin',
  'errors.INVALID_URL': 'common.askAdmin',
  'errors.PROVIDER_DISABLED': 'common.askAdmin',
  'errors.PLAN_CONNECTION_EXPIRED': 'common.askAdmin',
  'errors.PROVIDER_AUTH_FAILED': 'common.askAdmin',
  'errors.PROVIDER_NOT_FOUND': 'common.askAdmin',
  'errors.PROVIDER_UNREACHABLE': 'common.askAdmin',
  'imageErrors.PROVIDER_AUTH_FAILED': 'common.askAdmin',
  'imageErrors.PROVIDER_NOT_FOUND': 'common.askAdmin',
  'imageErrors.PROVIDER_UNREACHABLE': 'common.askAdmin',
  'chat.error.toolCallingRequired': 'common.askAdmin',
  'chat.error.geminiNativeRequired': 'common.askAdmin',
  'generation.qwenCloneNewGenerationHint': 'common.askAdmin',
  'voice.error.notConfigured': 'common.askAdmin',
  'settings.chatgptPlan.connectInSettings': 'common.askAdmin',
  'settings.chatgptPlan.accountUnconfirmed': 'common.askAdmin',
  'settings.chatgptPlan.modelUnavailable': 'common.askAdmin',
} as const;

export function WorkbenchShellExtensionsProvider({
  value = EMPTY,
  children,
}: {
  readonly value?: WorkbenchShellExtensions;
  readonly children?: ReactNode;
}) {
  const outer = useContext(WorkbenchShellExtensionsContext);
  const merged = useMemo(
    () => (outer === EMPTY ? value : mergeWorkbenchShellExtensions(outer, value)),
    [outer, value],
  );
  return (
    <WorkbenchShellExtensionsContext.Provider value={merged}>
      {value.hidden?.includes('settings') ? (
        <I18nOverridesProvider aliases={hiddenSettingsCopy}>{children}</I18nOverridesProvider>
      ) : (
        children
      )}
    </WorkbenchShellExtensionsContext.Provider>
  );
}

export function useWorkbenchShellExtensions(): WorkbenchShellExtensions {
  return useContext(WorkbenchShellExtensionsContext);
}

/** Whether the host hides a built-in entry (`hidden`). */
export function useIsHidden(entry: WorkbenchShellEntry): boolean {
  return useWorkbenchShellExtensions().hidden?.includes(entry) ?? false;
}

// Both the router and window.open consume these paths. Reject network paths,
// including ones exposed by URL normalization (e.g. /a/..//example.org).
function localRoute(href?: string): string | undefined {
  if (!href?.startsWith('/') || href.startsWith('//') || /[\\\t\r\n]/.test(href)) return;
  if (new URL(href, 'https://localhost').pathname.startsWith('//')) return;
  return href;
}

export function useClassroomHref(): (courseId: string) => string {
  const { classroomHref: build } = useWorkbenchShellExtensions();
  return useMemo(
    () => (build ? (id: string) => localRoute(build(id)) ?? classroomHref(id) : classroomHref),
    [build],
  );
}

export function useClassroomExitHref(): string | undefined {
  return localRoute(useWorkbenchShellExtensions().classroomExitHref);
}

// Only rendered host pages can replace shell actions. Never run a link or
// arbitrary callback as a side effect of landing on a blank workspace.
export function shellDestination(
  extensions: WorkbenchShellExtensions,
  role: 'homeView' | 'newSessionView',
) {
  const id = extensions[role];
  if (
    !id ||
    !isWorkspaceViewId(id) ||
    id === WORKSPACE_LIBRARY_VIEW ||
    id === WORKSPACE_COURSES_VIEW ||
    id === WORKSPACE_MY_VIEW
  )
    return undefined;
  return extensions.navItems?.find((item) => item.id === id && item.render);
}

/** The host nav items that open a page, keyed by their view id. */
export function hostPageItems(
  extensions: WorkbenchShellExtensions,
): ReadonlyMap<string, WorkbenchShellNavItem> {
  const pages = new Map<string, WorkbenchShellNavItem>();
  for (const item of extensions.navItems ?? []) {
    if (item.render) pages.set(item.id, item);
  }
  return pages;
}
