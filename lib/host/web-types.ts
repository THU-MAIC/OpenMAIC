/**
 * What `host/web.tsx` exports, and what core does with it. The file is part of
 * the browser's bundle and everything in it is read synchronously: what differs
 * by request comes with the bootstrap (`host/server.ts`, `useBootstrap()`).
 */
import type { ComponentType, ReactNode } from 'react';
import type { RouteObject } from 'react-router-dom';

import type { Bootstrap, HomeMode } from '@/lib/bootstrap/types';
import type { ErrorSentences } from '@/lib/i18n/error-text';

export interface HostWeb {
  /** Wraps every page, inside the router. */
  readonly HostProviders: ComponentType<{ children: ReactNode }>;
  /** What the web app says for the host's own error codes, by language and code. */
  readonly errorSentences?: ErrorSentences;
  /** Pages of the host, after core's own: a path core has stays core's. */
  readonly extraRoutes?: readonly RouteObject[];
  /** Goes around the page of one course, `/classroom/:id`. */
  readonly ClassroomWrapper?: ComponentType<{ children: ReactNode }>;
  /** Decides what `/` is, in place of `bootstrap.homeMode`. */
  readonly resolveHomeMode?: (bootstrap: Bootstrap) => HomeMode;
}
