import type { ReactNode } from 'react';

import type { HostWeb } from '@/lib/host/web-types';

/** Wraps every page. Put the providers of your components here; `useBootstrap()` works in them. */
export function HostProviders({ children }: { children: ReactNode }): ReactNode {
  return children;
}

/** What the web app says for your own error codes, by language and code. */
export const errorSentences: HostWeb['errorSentences'] = {};

/** Pages of your own, such as `[{ path: '/schools', lazy: () => import('./schools') }]`. */
export const extraRoutes: HostWeb['extraRoutes'] = [];

/** Goes around the page of one course. */
export const ClassroomWrapper: HostWeb['ClassroomWrapper'] = undefined;

/** Decides what `/` is, such as by `bootstrap.homeMode` or a value your server added. */
export const resolveHomeMode: HostWeb['resolveHomeMode'] = undefined;
