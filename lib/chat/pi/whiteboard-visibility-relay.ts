import { createHash } from 'node:crypto';
import { SlidingWindowFailureLimiter } from '@/lib/server/attempt-limiter';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  AGENT_EVENT_NOTIFY_CHANNEL,
  VISIBILITY_SIGNAL,
} from '@/lib/server/agent-runtime/event-notify-bus';
import { visibilityToken, type VisibilityReply } from './whiteboard-visibility';

// Only local misses reach this publisher. Charge every submission, including
// successful NOTIFYs: a commit does not prove that any query matched.
const relayAttempts = new SlidingWindowFailureLimiter({
  maxFailures: 12,
  windowMs: 5_000,
  maxIdentities: 1_024,
});

// Bound background work even when a pool checkout outlives the HTTP response.
const MAX_IN_FLIGHT = 2;
// Allow for first-use schema bootstrap, then limit checkout and SQL separately.
const RELAY_BUDGET_MS = 1_000;
const SEND_BUDGET_MS = 250;
let inFlight = 0;

export async function relayVisibility(
  reply: VisibilityReply,
  signal: AbortSignal,
): Promise<boolean> {
  const url = process.env.DATABASE_URL;
  if (
    !url ||
    signal.aborted ||
    inFlight >= MAX_IN_FLIGHT ||
    !/^[a-zA-Z0-9_-]{21}$/.test(reply.queryId) ||
    reply.stageId.length > 1024
  )
    return false;

  // Hash before the limiter bounds its keys so long owner IDs stay distinct.
  const owner = createHash('sha256').update(reply.learnerKey).digest('hex');
  if (relayAttempts.consume(owner).limited) return false;

  const deadline = performance.now() + RELAY_BUDGET_MS;
  inFlight++;
  const send = publish(url, reply, signal, deadline)
    .catch(() => false)
    .finally(() => {
      inFlight--;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      send,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), RELAY_BUDGET_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function publish(url: string, reply: VisibilityReply, signal: AbortSignal, expires: number) {
  const { pool } = await getServerPersistenceProvider(url);
  const deadline = Math.min(expires, performance.now() + SEND_BUDGET_MS);
  // pg can temporarily queue callers even while idle clients are available.
  const reserved = pool.totalCount - pool.idleCount + pool.waitingCount;
  if (reserved >= pool.options.max - 1 || signal.aborted || performance.now() >= deadline)
    return false;
  const client = await pool.connect();
  let discard = false;
  try {
    if (signal.aborted || performance.now() >= deadline) return false;
    const message = JSON.stringify({
      kind: VISIBILITY_SIGNAL,
      token: visibilityToken(reply, reply.visibility),
    });
    // A client-side timeout alone can leave the statement running on the server.
    const run = async (text: string, values?: string[]) => {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0 || signal.aborted) throw new Error('Visibility relay expired');
      const query = { text, values, query_timeout: remaining };
      await client.query(query);
    };
    await run("BEGIN; SET LOCAL statement_timeout = '100ms'");
    await run('SELECT pg_notify($1, $2)', [AGENT_EVENT_NOTIFY_CHANNEL, message]);
    await run('COMMIT');
    return true;
  } catch {
    // Never return an open transaction or a timed-out query to the pool.
    discard = true;
    return false;
  } finally {
    client.release(discard);
  }
}
