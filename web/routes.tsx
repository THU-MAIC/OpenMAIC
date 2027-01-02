/**
 * The pages, by address. Each is loaded with its first visit. What a page needs
 * to know of the server is in the bootstrap: nothing here may import server code.
 */
import { useState, type ReactNode } from 'react';
import {
  Navigate,
  useLocation,
  useNavigationType,
  useParams,
  type RouteObject,
} from 'react-router-dom';

import { useBootstrap } from '@/lib/bootstrap/context';
import type { Bootstrap } from '@/lib/bootstrap/types';
import type { HostWeb } from '@/lib/host/web-types';

import { Layout } from './layout';
import { NotFound, PageError } from './pages/not-found';

/** Whether `/` is the workspace. It is not where the workspace could not work. */
export function isWorkspaceHome(bootstrap: Bootstrap, resolve?: HostWeb['resolveHomeMode']) {
  const mode = resolve?.(bootstrap) ?? bootstrap.homeMode;
  return mode === 'workspace' && bootstrap.workbenchEnabled;
}

type Page = () => ReactNode;

/** Renders the page only while the server has the feature it is for. */
const when = (feature: 'workbenchEnabled' | 'sandboxWorkspaceEnabled', Page: Page) =>
  function Gated() {
    return useBootstrap()[feature] ? <Page /> : <NotFound />;
  };

/**
 * `/` and `/workspace`. One component for both: the workspace writes what is open
 * in it to the address by itself (`use-workspace-pane-navigation.ts`), so Back can
 * lead from one address to the other inside the same workspace, which must not
 * lose its state. A link does start it anew, with what the link names.
 */
async function loadHome(bootstrap: Bootstrap, resolve: HostWeb['resolveHomeMode']) {
  const workspaceHome = isWorkspaceHome(bootstrap, resolve);
  // Only what can be shown: each is a large part of the app.
  const [workspace, classic] = await Promise.all([
    bootstrap.workbenchEnabled ? import('@/components/workbench/WorkspaceEntry') : undefined,
    workspaceHome ? undefined : import('./pages/classic-home'),
  ]);
  return function Home() {
    const { pathname, key } = useLocation();
    const byLink = useNavigationType() !== 'POP';
    const [visit, setVisit] = useState(key);
    if (byLink && visit !== key) setVisit(key);

    const wantsWorkspace = workspaceHome || pathname.startsWith('/workspace');
    if (wantsWorkspace && workspace) return <workspace.WorkspaceEntry key={visit} />;
    if (wantsWorkspace || !classic) return <Navigate to="/" replace />;
    return <classic.ClassicHomePage maxDocumentBytes={bootstrap.maxDocumentBytes} />;
  };
}

async function loadClassroom(Wrapper: HostWeb['ClassroomWrapper']) {
  const { ClassroomSurface } = await import('@/components/classroom/ClassroomSurface');
  return function ClassroomPage() {
    const { id } = useParams();
    const page = <ClassroomSurface classroomId={id!} variant="page" />;
    return Wrapper ? <Wrapper>{page}</Wrapper> : page;
  };
}

export function createRoutes(host: HostWeb, bootstrap: Bootstrap): RouteObject[] {
  let home: ReturnType<typeof loadHome> | undefined;
  const lazyHome = async () => ({
    Component: await (home ??= loadHome(bootstrap, host.resolveHomeMode)),
  });
  return [
    {
      Component: Layout,
      HydrateFallback: () => null,
      children: [
        {
          ErrorBoundary: PageError,
          children: [
            { path: '/', lazy: lazyHome },
            { path: '/workspace', lazy: lazyHome },
            {
              // Links from before the workspace started conversations by itself.
              path: '/workbench/new',
              lazy: async () => {
                const { WorkbenchLaunchBridge } = await import('./pages/workbench-launch');
                return { Component: when('workbenchEnabled', WorkbenchLaunchBridge) };
              },
            },
            {
              path: '/classroom/:id',
              lazy: async () => ({ Component: await loadClassroom(host.ClassroomWrapper) }),
            },
            {
              path: '/pbl-v3',
              lazy: async () => {
                const { default: PBLExamples } = await import('./pages/pbl-examples');
                return { Component: when('sandboxWorkspaceEnabled', PBLExamples) };
              },
            },
            {
              path: '/generation-preview',
              lazy: async () => ({
                Component: (await import('./pages/generation-preview')).default,
              }),
            },
            {
              path: '/eval/whiteboard',
              lazy: async () => ({ Component: (await import('./pages/eval-whiteboard')).default }),
            },
            ...(host.extraRoutes ?? []),
            { path: '*', Component: NotFound },
          ],
        },
      ],
    },
  ];
}
