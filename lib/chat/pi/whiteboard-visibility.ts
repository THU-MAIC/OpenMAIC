import { createHmac } from 'node:crypto';
import {
  subscribeVisibilitySignal,
  VISIBILITY_SIGNAL,
  waitForEventListener,
} from '@/lib/server/agent-runtime/event-notify-bus';
import { nanoid } from 'nanoid';

export type WhiteboardVisibility = 'open' | 'closed' | 'unknown';

type PendingVisibilityQuery = {
  queryId: string;
  stageId: string;
  learnerKey: string;
  resolve: (visibility: WhiteboardVisibility) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  deadline: number;
  unsubscribe: (() => void)[];
  settled: boolean;
};

type PendingVisibilityState = Map<string, PendingVisibilityQuery>;

const PENDING_VISIBILITY_KEY = Symbol.for('openmaic.pi.whiteboard-visibility.pending');
const globalState = globalThis as typeof globalThis & {
  [key: symbol]: PendingVisibilityState | undefined;
};
const pendingQueries = (globalState[PENDING_VISIBILITY_KEY] ??= new Map());

function abortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException(
        typeof signal.reason === 'string' ? signal.reason : 'Operation aborted',
        'AbortError',
      );
}

function settle(
  entry: PendingVisibilityQuery,
  outcome: { visibility: WhiteboardVisibility } | { error: unknown },
): void {
  if (entry.settled) return;
  entry.settled = true;
  clearTimeout(entry.timer);
  for (const off of entry.unsubscribe) off();
  if (entry.signal && entry.onAbort) {
    entry.signal.removeEventListener('abort', entry.onAbort);
  }
  if (pendingQueries.get(entry.queryId) === entry) {
    pendingQueries.delete(entry.queryId);
  }
  if ('error' in outcome) entry.reject(outcome.error);
  else entry.resolve(outcome.visibility);
}

function uniqueQueryId(): string {
  let queryId = nanoid();
  while (pendingQueries.has(queryId)) queryId = nanoid();
  return queryId;
}

export async function queryWhiteboardVisibility(opts: {
  stageId: string;
  learnerKey: string;
  signal?: AbortSignal;
  timeoutMs: number;
  dispatch: (queryId: string) => Promise<void>;
}): Promise<WhiteboardVisibility> {
  if (opts.signal?.aborted) throw abortReason(opts.signal);
  const queryId = uniqueQueryId();

  const result = new Promise<WhiteboardVisibility>((resolve, reject) => {
    const entry: PendingVisibilityQuery = {
      queryId,
      stageId: opts.stageId,
      learnerKey: opts.learnerKey,
      resolve,
      reject,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      signal: opts.signal,
      deadline: performance.now() + opts.timeoutMs,
      unsubscribe: [],
      settled: false,
    };

    entry.timer = setTimeout(() => settle(entry, { visibility: 'unknown' }), opts.timeoutMs);
    if (opts.signal) {
      entry.onAbort = () => settle(entry, { error: abortReason(opts.signal!) });
      opts.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    pendingQueries.set(queryId, entry);

    void Promise.resolve()
      .then(async () => {
        if (entry.settled) return;
        if (process.env.DATABASE_URL) {
          for (const visibility of ['open', 'closed'] as const) {
            const token = visibilityToken(entry, visibility);
            entry.unsubscribe.push(
              subscribeVisibilitySignal(token, () => accept(entry, visibility)),
            );
          }
          await waitForEventListener(Math.min(80, opts.timeoutMs / 4));
        }
        if (current(entry)) await opts.dispatch(queryId);
      })
      .catch(() => {
        if (opts.signal?.aborted) settle(entry, { error: abortReason(opts.signal) });
        else settle(entry, { visibility: 'unknown' });
      });
  });

  return result;
}

type Visibility = Exclude<WhiteboardVisibility, 'unknown'>;
type QueryKey = Pick<PendingVisibilityQuery, 'queryId' | 'stageId' | 'learnerKey'>;
export type VisibilityReply = QueryKey & { visibility: Visibility };

// Only the opaque match value crosses the database channel. Owner comes from
// the authenticated request and the random query ID stays off the channel.
export function visibilityToken(key: QueryKey, value: Visibility): string {
  return createHmac('sha256', key.queryId)
    .update(JSON.stringify([VISIBILITY_SIGNAL, key.learnerKey, key.stageId, value]))
    .digest('hex');
}

function current(entry: PendingVisibilityQuery): boolean {
  if (entry.settled || pendingQueries.get(entry.queryId) !== entry) return false;
  // The timer may still be queued behind the callback.
  if (performance.now() >= entry.deadline) {
    settle(entry, { visibility: 'unknown' });
    return false;
  }
  return true;
}

function accept(entry: PendingVisibilityQuery, visibility: Visibility): boolean {
  if (!current(entry)) return false;
  settle(entry, { visibility });
  return true;
}

export function receiveLocalVisibility(opts: VisibilityReply): 'missing' | 'rejected' | 'accepted' {
  const entry = pendingQueries.get(opts.queryId);
  if (!entry) return 'missing';
  if (entry.stageId !== opts.stageId || entry.learnerKey !== opts.learnerKey) return 'rejected';
  return accept(entry, opts.visibility) ? 'accepted' : 'rejected';
}

export function settleWhiteboardVisibility(opts: VisibilityReply): boolean {
  return receiveLocalVisibility(opts) === 'accepted';
}
