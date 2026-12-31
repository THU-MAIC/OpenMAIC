'use client';

/**
 * Client-owned navigation for the Pro workspace panes.
 *
 * `session`, `course` and `view` describe view state inside one already-mounted
 * workspace. Sending those changes through the router would make every
 * address-bar mirror repaint the whole workbench. This controller keeps the live
 * state in React, mirrors it to the address bar with the native History API,
 * and restores it on browser back/forward.
 *
 * The router does not notice those writes, so its own location stays that of the
 * last link. Read `window.location` where the workspace's address matters.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkbenchShellExtensions } from '@/lib/workbench/shell-extensions';
import {
  readWorkspacePanes,
  samePanes,
  workspaceHref,
  type WorkspacePanes,
} from '@/lib/workbench/workspace-panes';

export type WorkspacePaneHistoryMode = 'push' | 'replace';

/** What {@link WorkspacePaneNavigation.update} makes of the panes as they are. */
export type WorkspacePaneUpdate = {
  readonly next: WorkspacePanes;
  readonly mode: WorkspacePaneHistoryMode;
} | null;

export interface WorkspacePaneNavigation {
  readonly panes: WorkspacePanes;
  readonly push: (next: WorkspacePanes) => void;
  readonly replace: (next: WorkspacePanes) => void;
  /**
   * Navigate from the panes as they are when this runs, not as some earlier
   * render saw them. For work that finishes later (a created session, a
   * confirmed deletion) or runs in the background (an agent-created course):
   * both the next panes and the history mode are decided from the current
   * state, so the teacher opening the knowledge base meanwhile is respected.
   * `null` leaves everything as it is.
   */
  readonly update: (decide: (current: WorkspacePanes) => WorkspacePaneUpdate) => void;
}

export function useWorkspacePaneNavigation(initialPanes: WorkspacePanes): WorkspacePaneNavigation {
  const [panes, setPanes] = useState(initialPanes);
  const panesRef = useRef(initialPanes);
  const { preservePathname } = useWorkbenchShellExtensions();

  const commit = useCallback(
    (next: WorkspacePanes, mode: WorkspacePaneHistoryMode) => {
      if (samePanes(next, panesRef.current)) return;
      panesRef.current = next;
      setPanes(next);

      // An embedded shell must still enter through its host on reload. Keep
      // only the pathname: pane parameters are owned by the workspace.
      let href = workspaceHref(next);
      if (preservePathname) {
        const url = new URL(href, window.location.origin);
        url.pathname = window.location.pathname;
        href = url.href;
      }
      if (mode === 'push') window.history.pushState(null, '', href);
      else window.history.replaceState(null, '', href);
    },
    [preservePathname],
  );

  useEffect(() => {
    const restoreFromHistory = () => {
      const restored = readWorkspacePanes(new URLSearchParams(window.location.search));
      if (samePanes(restored, panesRef.current)) return;
      panesRef.current = restored;
      setPanes(restored);
    };
    window.addEventListener('popstate', restoreFromHistory);
    return () => window.removeEventListener('popstate', restoreFromHistory);
  }, []);

  const push = useCallback((next: WorkspacePanes) => commit(next, 'push'), [commit]);
  const replace = useCallback((next: WorkspacePanes) => commit(next, 'replace'), [commit]);
  const update = useCallback(
    (decide: (current: WorkspacePanes) => WorkspacePaneUpdate) => {
      const decided = decide(panesRef.current);
      if (decided) commit(decided.next, decided.mode);
    },
    [commit],
  );
  return useMemo(() => ({ panes, push, replace, update }), [panes, push, replace, update]);
}
