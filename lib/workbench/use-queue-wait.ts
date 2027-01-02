import { useEffect, useState } from 'react';
import { useRunningSessions } from './running-sessions';
import { workbenchSessions } from './session-client';

// Chat and preview can display the same request. Share a single capacity probe.
const probes = new Map<
  string,
  { listeners: Set<() => void>; timer: ReturnType<typeof setInterval> }
>();

function watchCapacity(sessionId: string, onBusy: () => void) {
  let probe = probes.get(sessionId);
  if (!probe) {
    const listeners = new Set<() => void>();
    const read = async () => {
      try {
        if (await workbenchSessions.isWaitingForWorker(sessionId)) {
          for (const listener of listeners) listener();
        }
      } catch {
        // A failed read tells us nothing about capacity. Retry on the next tick.
      }
    };
    probe = { listeners, timer: setInterval(read, 2_000) };
    probes.set(sessionId, probe);
    void read();
  }
  probe.listeners.add(onBusy);
  return () => {
    probe.listeners.delete(onBusy);
    if (!probe.listeners.size) {
      clearInterval(probe.timer);
      probes.delete(sessionId);
    }
  };
}

/**
 * A fresh request is queued even on an idle runner. Wait for another active
 * conversation on the owner's rail or a cluster-wide queueWait signal, then
 * keep the notice until this request leaves the queue.
 */
export function useQueueWait(sessionId: string | null, queued: boolean): boolean {
  const otherActive = useRunningSessions((s) => [...s.ids].some((id) => id !== sessionId));
  const [held, setHeld] = useState<string | null>(null);
  const key = queued ? (sessionId ?? '__no_session__') : null;
  const show = key !== null && (held === key || otherActive);
  const next = show ? key : null;
  if (held !== next) setHeld(next);

  useEffect(() => {
    if (!queued || !sessionId || show) return;
    return watchCapacity(sessionId, () => setHeld(sessionId));
  }, [queued, sessionId, show]);
  return show;
}
