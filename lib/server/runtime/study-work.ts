import type { HostRole } from '@/lib/host/types';
import {
  notifyDurableAgentEvent,
  type NotifyQueryable,
} from '@/lib/server/agent-runtime/event-notify-bus';

let role: HostRole = 'standalone';

export function configureStudyWork(value: HostRole) {
  role = value;
}

/** Called after commit. A lost notification is covered by the periodic recovery scan. */
export async function dispatchStudyWork(
  kind: 'learning-execution' | 'guided-teaching',
  database: () => Promise<NotifyQueryable>,
  local: () => void | Promise<void>,
) {
  if (role !== 'api') return local();
  try {
    await notifyDurableAgentEvent(await database(), { kind });
  } catch {
    console.warn('[study] Worker notification failed. The next scan will pick up pending work.');
  }
}

export function isStudyWorker() {
  return role === 'worker';
}
