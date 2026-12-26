'use client';

/** Follow one generation run from a React component (see `RunFollower`). */
import { useCallback, useEffect, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import { FetchEventSource } from '@/lib/utils/fetch-event-source';

import { fetchGenerationRun } from './api';
import { openNotifiedRunEvents } from './notified-run-events';
import { RunFollower, type RunFollowerState, type RunFollowStatus } from './follower';
import type { RunView } from './types';

const log = createLogger('GenerationRun');

export type { RunFollowStatus } from './follower';

export interface FollowedRun {
  view: RunView | null;
  status: RunFollowStatus;
  /** True once the stream replayed everything the run logged before it attached. */
  caughtUp: boolean;
  /** The refusal behind `signed-out`: what its sentence is chosen by. */
  refusalCode?: string;
  /** Read the snapshot again and follow the events again (after a command). */
  refresh: () => Promise<void>;
}

const INITIAL: RunFollowerState = { view: null, status: 'loading', caughtUp: false };

export interface GenerationRunOptions {
  /**
   * Read the run's events when the page's notifications name it, and hold no
   * stream for it: for a page that listens to the notifications anyway.
   */
  notified?: boolean;
}

/** Follow a run for this page until `close`. */
export function followRun(
  runId: string,
  { notified = false }: GenerationRunOptions,
  onChange: (state: RunFollowerState) => void,
): Pick<RunFollower, 'wake' | 'close'> {
  const follower = new RunFollower(runId, {
    fetchSnapshot: fetchGenerationRun,
    openEvents:
      typeof EventSource === 'undefined'
        ? null
        : notified
          ? (_url, after) => openNotifiedRunEvents(runId, after)
          : (url) => new FetchEventSource(url),
    onChange,
    onWarn: (message, error) => log.warn(`${message}:`, error),
    isVisible: () => document.visibilityState === 'visible',
  });
  void follower.start();
  // A page shown again reads the run at once (a throttled tab may have
  // missed polls, or its stream may have dropped); so does a sign-in.
  const onVisible = () => {
    if (document.visibilityState === 'visible') void follower.wake('visible');
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('auth-change', onVisible);
  return {
    wake: (reason) => follower.wake(reason),
    close: () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('auth-change', onVisible);
      follower.close();
    },
  };
}

export function useGenerationRun(
  runId: string | null,
  { notified = false }: GenerationRunOptions = {},
): FollowedRun {
  const [state, setState] = useState<{ runId: string | null; value: RunFollowerState }>({
    runId,
    value: INITIAL,
  });
  const followerRef = useRef<ReturnType<typeof followRun> | null>(null);

  useEffect(() => {
    if (!runId) return;
    const follower = followRun(runId, { notified }, (value) => setState({ runId, value }));
    followerRef.current = follower;
    return () => {
      follower.close();
      if (followerRef.current === follower) followerRef.current = null;
    };
  }, [runId, notified]);

  const refresh = useCallback(async () => {
    await followerRef.current?.wake();
  }, []);

  // A state left from another run id reads as loading.
  const value = state.runId === runId ? state.value : INITIAL;
  return {
    view: value.view,
    status: runId ? value.status : 'missing',
    caughtUp: value.caughtUp,
    refusalCode: value.refusalCode,
    refresh,
  };
}
