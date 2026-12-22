import 'server-only';
import { setTimeout as delay } from 'node:timers/promises';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { subscribeAgentEventWakeup } from '@/lib/server/agent-runtime/event-notify-bus';
import {
  acquireRunStreamSlot,
  polledEventStream,
  sseFrame,
  sseHeaders,
} from '@/lib/server/generation/run/sse';
import { SandboxError } from '@/lib/sandbox/errors';
import type { LearningWorkbench } from '@/lib/pbl/v3/workbench';
import { LearningStore } from './store';
import { learningView, type LearningObservation } from './runtime';
import { workbenchView } from './workbench';
import { environmentReleaseCommitted } from './environment';

const RECONCILE_MS = 25_000;
const EXECUTION_MS = 1_000;
const ACTIVE = new Set(['starting', 'running', 'unknown']);

/** A replacement snapshot on every attach also repairs gaps across reconnects. */
export async function learningEventResponse(
  principal: OwnerPrincipal,
  id: string,
  signal: AbortSignal,
): Promise<Response> {
  const store = await LearningStore.open();
  await store.get(id, principal.ownerId);
  const release = acquireRunStreamSlot(principal.ownerId);
  if (!release) throw new SandboxError('PBL_BUSY', 429, 'Too many learning streams are open.');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal]);
  const subscriptions = new Map<string, () => void>();
  let wake: () => void = () => {};
  let closed = false;
  let observation: LearningObservation | undefined;
  let observationVersion = 0;
  let observedAt = 0;
  let checkedAt = 0;
  let executionPending = false;
  let sourceRetryMs = 0;
  const pollIntervalMs = () => (executionPending ? EXECUTION_MS : sourceRetryMs || RECONCILE_MS);
  let work: LearningWorkbench | null = null;
  let workKey = '';
  let last = '';
  let confirmedAt = 0;
  const subscribe = (sessionIds: string[]) => {
    const wanted = new Set([id, ...sessionIds]);
    for (const [key, unsubscribe] of subscriptions) {
      if (!wanted.has(key)) {
        unsubscribe();
        subscriptions.delete(key);
      }
    }
    if (closed) return;
    for (const sessionId of wanted) {
      if (!subscriptions.has(sessionId))
        subscriptions.set(
          sessionId,
          subscribeAgentEventWakeup({ kind: 'session', sessionId }, () => {
            if (sessionId === id) {
              observationVersion++;
              observation = undefined;
              sourceRetryMs = 0;
            }
            wake();
          }),
        );
    }
  };
  const body = polledEventStream({
    wakeup: { kind: 'session', sessionId: id },
    signal: lifetime,
    subscribe: (read) => {
      wake = read;
      subscribe([]);
      return () => {
        closed = true;
        for (const unsubscribe of subscriptions.values()) unsubscribe();
        subscriptions.clear();
      };
    },
    // Provider commands have no completion callback. Observe active execution
    // here; idle reconciliation also repairs lost NOTIFYs. Neither renews leases.
    pollIntervalMs,
    onClose: release,
    read: async (write, phase) => {
      // Coalesce token bursts before rebuilding the bounded transcript. The
      // shared transport serializes reads and bounds the slow client's queue.
      if (phase === 'live') await delay(250, undefined, { signal: lifetime });
      if (closed) return;
      try {
        const row = await store.get(id, principal.ownerId);
        if (closed) return;
        const roles = await store.roles(id);
        if (closed) return;
        subscribe(roles.map((role) => role.session_id));
        const version = observationVersion;
        const now = Date.now();
        const checkHealth = !observation || now - checkedAt >= RECONCILE_MS;
        const observe =
          checkHealth ||
          !observation ||
          observation.revision !== row.revision ||
          observation.environmentId !== row.environment_id ||
          now - observedAt >= pollIntervalMs();
        let view = await learningView(principal, id, {
          passive: true,
          checkHealth,
          ...(observe ? {} : { observation }),
        });
        // A failed provider read or source listing projects as "unknown". Confirm it
        // before a single inconclusive sample tears down an existing preview.
        if (
          !closed &&
          version === observationVersion &&
          view.application &&
          view.environment?.state === 'unknown' &&
          !view.environment.releasing &&
          view.environmentId &&
          work?.environmentId === view.environmentId &&
          row.environment_id === view.environmentId &&
          !environmentReleaseCommitted(row, view.environmentId)
        ) {
          view = await learningView(principal, id, { passive: true, checkHealth: true });
        }
        // A confirmed file edit may wake this stream during a slow sandbox read.
        // The queued read will see its bytes; do not cache this earlier observation over it.
        if (closed || version !== observationVersion) return;
        if (observe) {
          observation = view;
          observedAt = now;
          if (checkHealth) checkedAt = now;
          // A finished test or plan can briefly contend with a sandbox operation for its
          // source read. Keep the action closed and retry the proof before the idle poll.
          const sourcePending =
            view.environment?.ready &&
            !row.evaluation &&
            (view.testedVersion === 'unavailable' || view.planApprovalHash === null);
          sourceRetryMs = sourcePending
            ? Math.min(sourceRetryMs ? sourceRetryMs * 2 : EXECUTION_MS, RECONCILE_MS)
            : 0;
        }
        const key = `${view.environmentId}:${view.revision}:${view.busy}:${view.environment?.ready}`;
        if (!view.environment?.ready) {
          work = null;
          workKey = '';
        } else if (workKey !== key || observe) {
          const observedWork = await workbenchView(principal, id, { passive: true });
          // A stop or replacement may have been published while reading the old run.
          if (closed || version !== observationVersion) return;
          work = observedWork;
          workKey = key;
        }
        if (closed) return;
        executionPending =
          !!row.evaluation || !!work?.commands.some((cmd) => ACTIVE.has(cmd.state));
        const frame = sseFrame('learning', { view, workbench: work });
        // Never advance the replacement cursor when backpressure rejects a frame.
        if (frame !== last) {
          if (write(frame)) {
            last = frame;
            confirmedAt = Date.now();
          }
        } else if (Date.now() - confirmedAt >= RECONCILE_MS) {
          // Confirm a successful projection, not just a live transport heartbeat.
          if (write(sseFrame('observed', { id }))) confirmedAt = Date.now();
        }
      } catch (error) {
        if (closed) return;
        if (error instanceof SandboxError && error.status === 404) {
          write(sseFrame('unavailable', {}));
          stop.abort();
          return;
        }
        // A failed observation must not leave stale permissions on screen.
        // Close through the normal reconnect path without exposing SDK errors.
        write(sseFrame('retry', {}));
        stop.abort();
      }
    },
  });
  return new Response(body, { headers: sseHeaders(new Headers({ 'x-accel-buffering': 'no' })) });
}
