/**
 * Connecting a token plan by signing in to an account. A browser on the
 * server's own machine comes back by itself (loopback redirect); any other
 * browser gets a code to enter on the provider's page, and the waiting
 * settings page drives the polling. Closing that page abandons the attempt.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { nodePostgresTransaction } from '@openmaic/storage/server/reference';

import type { Locale } from '@/lib/i18n/types';
import { createLogger } from '@/lib/logger';
import type { PlanApplyMode } from '@/lib/model-settings/token-plan';
import type { PlanAccountOutcome, PlanAccountStart } from '@/lib/plan-accounts/shared';
import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { isSealedSecret, openSecret, sealSecret } from '@/lib/server/secret-box';

import {
  authorizationUrl,
  exchangeCode,
  hashState,
  PlanAccountProviderError,
  pollDeviceToken,
  randomToken,
  revokeToken,
  startDeviceAuthorization,
} from './oauth';
import { accountPlan, savePlanCredential, type AccountPlan } from './save';

const log = createLogger('PlanAccounts');

const BROWSER_TTL_MS = 15 * 60 * 1000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** While one request asks the provider, no other may: longer than that request can take. */
const POLL_LEASE_SECONDS = 60;

type Pending = { mode: PlanApplyMode } & (
  | { verifier: string; redirectUri: string; returnTo: string; locale?: Locale }
  | { deviceCode: string }
);

interface Row extends Record<string, unknown> {
  owner_id: string;
  plan: string;
  pending: unknown;
}

const context = (id: string) => `plan-account:sign-in:v1:${id}`;

async function database() {
  return (await getServerPersistenceProvider(process.env.DATABASE_URL ?? '')).pool;
}

/** The port a browser on this machine reaches the server on; undefined for any other. */
function loopbackPort(origin: string | undefined): string | undefined {
  if (!origin || !URL.canParse(origin)) return undefined;
  const url = new URL(origin);
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) return undefined;
  return url.port || '80';
}

/** Whether a sign-in started at `origin` brings the browser back; any other needs a code. */
export const returnsToThisMachine = (origin: string | undefined) =>
  loopbackPort(origin) !== undefined;

/** One attempt per workspace and plan: starting again ends the one before. */
async function savePending(
  pool: Parameters<typeof nodePostgresTransaction>[0],
  row: { id: string; ownerId: string; plan: string; expiresAt: number; interval?: number },
  pending: Pending,
): Promise<void> {
  await nodePostgresTransaction(pool)(async (tx) => {
    // A claim either takes this attempt along or has retired the owner by now.
    await fenceOwnerWrite(tx, row.ownerId);
    await tx.query(
      'DELETE FROM plan_account_sign_ins WHERE expires_at < now() OR (owner_id = $1 AND plan = $2)',
      [row.ownerId, row.plan],
    );
    await tx.query(
      `INSERT INTO plan_account_sign_ins
         (id, owner_id, plan, pending, expires_at, poll_seconds, next_poll_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::int, now() + make_interval(secs => $6::int))`,
      [
        row.id,
        row.ownerId,
        row.plan,
        JSON.stringify(sealSecret(JSON.stringify(pending), context(row.id))),
        new Date(row.expiresAt),
        row.interval ?? null,
      ],
    );
  });
}

export async function startPlanSignIn(
  ownerId: string,
  plan: AccountPlan,
  request: { origin?: string; mode: PlanApplyMode; locale?: Locale },
): Promise<PlanAccountStart> {
  const pool = await database();
  const { mode, locale } = request;
  const port = loopbackPort(request.origin);
  if (port) {
    // Providers register 127.0.0.1, not localhost. A page opened at localhost
    // shares no cookie with it, so the callback goes by `state` alone.
    const redirectUri = `http://127.0.0.1:${port}/oauth/${plan.id}/callback`;
    const state = randomToken();
    const verifier = randomToken();
    const attemptId = hashState(state);
    const expiresAt = Date.now() + BROWSER_TTL_MS;
    await savePending(
      pool,
      { id: attemptId, ownerId, plan: plan.id, expiresAt },
      { mode, verifier, redirectUri, returnTo: new URL(request.origin!).origin, locale },
    );
    const url = authorizationUrl(plan.account, { redirectUri, state, verifier });
    return { flow: 'browser', attemptId, url, expiresAt };
  }
  const device = await startDeviceAuthorization(plan.account);
  const attemptId = randomToken();
  const expiresAt = Date.now() + device.expiresIn * 1000;
  await savePending(
    pool,
    { id: attemptId, ownerId, plan: plan.id, expiresAt, interval: device.interval },
    { mode, deviceCode: device.deviceCode },
  );
  const { url, userCode, interval } = device;
  return { flow: 'code', attemptId, url, userCode, interval, expiresAt };
}

function openPending(id: string, row: Row): Pending {
  if (!isSealedSecret(row.pending)) throw new Error('the sign-in holds nothing to finish it with');
  return JSON.parse(openSecret(row.pending, context(id))) as Pending;
}

/** Record how an attempt ended, unless it was cancelled or replaced meanwhile. */
async function finish(q: Queryable, id: string, outcome: PlanAccountOutcome): Promise<void> {
  await q.query(
    `UPDATE plan_account_sign_ins SET pending = NULL, next_poll_at = NULL, outcome = $2
      WHERE id = $1 AND outcome IS NULL`,
    [id, outcome],
  );
}

/** Save an issued credential, or give it back when nobody is waiting for it or it cannot be kept. */
async function keepCredential(
  id: string,
  plan: AccountPlan,
  mode: PlanApplyMode,
  credential: string,
): Promise<PlanAccountOutcome> {
  const pool = await database();
  try {
    // From here on the attempt cannot be cancelled. Its owner is read again:
    // the workspace may have moved to an account since the attempt was read.
    const { rows } = await pool.query<Pick<Row, 'owner_id'>>(
      `UPDATE plan_account_sign_ins SET pending = NULL, next_poll_at = NULL
        WHERE id = $1 AND outcome IS NULL RETURNING owner_id`,
      [id],
    );
    if (!rows[0]) {
      await revokeToken(plan.account, credential);
      return 'cancelled';
    }
    await savePlanCredential(pool, rows[0].owner_id, plan, credential, mode);
  } catch (error) {
    log.error('A plan credential could not be saved:', error);
    await revokeToken(plan.account, credential);
    await finish(pool, id, 'failed');
    return 'failed';
  }
  await finish(pool, id, 'connected');
  return 'connected';
}

export interface PlanCallbackResult {
  outcome: PlanAccountOutcome;
  /** Set when the callback belongs to a sign-in started here. */
  returnTo?: string;
  locale?: Locale;
}

/**
 * The provider sent the browser back. Its single-use `state` is what authorizes
 * this; `startedBy` also asks for the sign-in to be that one of that owner.
 */
export async function completePlanSignIn(
  plan: AccountPlan,
  params: URLSearchParams,
  startedBy?: { ownerId: string; attemptId: string },
): Promise<PlanCallbackResult> {
  const id = hashState(params.get('state') ?? '');
  if (startedBy && startedBy.attemptId !== id) return { outcome: 'expired' };
  const pool = await database();
  // Taking `pending` out makes the callback single-use, also across processes.
  const { rows } = await pool.query<Row>(
    `UPDATE plan_account_sign_ins s SET pending = NULL
       FROM (SELECT id, pending FROM plan_account_sign_ins WHERE id = $1 FOR UPDATE) held
      WHERE s.id = held.id AND s.plan = $2 AND s.outcome IS NULL AND s.next_poll_at IS NULL
        AND held.pending IS NOT NULL AND s.expires_at > now()
        AND ($3::text IS NULL OR s.owner_id = $3)
      RETURNING s.owner_id, s.plan, held.pending`,
    [id, plan.id, startedBy?.ownerId ?? null],
  );
  const row = rows[0];
  if (!row) return { outcome: 'expired' };
  let page: Omit<PlanCallbackResult, 'outcome'> = {};
  try {
    const pending = openPending(id, row);
    if (!('verifier' in pending)) throw new Error('not a browser sign-in');
    page = { returnTo: pending.returnTo, locale: pending.locale };
    const code = params.get('code');
    if (!code) {
      const outcome = params.get('error') === 'access_denied' ? 'denied' : 'failed';
      await finish(pool, id, outcome);
      return { ...page, outcome };
    }
    const credential = await exchangeCode(plan.account, { ...pending, code });
    return { ...page, outcome: await keepCredential(id, plan, pending.mode, credential) };
  } catch (error) {
    log.warn(`Signing in to ${plan.name} failed:`, error);
    await finish(pool, id, 'failed');
    return { ...page, outcome: 'failed' };
  }
}

/** How the owner's attempt stands. For a code, this is also what asks the provider. */
export async function planSignInOutcome(
  ownerId: string,
  planId: string,
  id: string,
): Promise<PlanAccountOutcome> {
  const pool = await database();
  const claimed = await pool.query<Row>(
    `UPDATE plan_account_sign_ins SET next_poll_at = now() + make_interval(secs => $3::int)
      WHERE id = $1 AND owner_id = $2 AND plan = $4 AND outcome IS NULL AND expires_at > now()
        AND next_poll_at <= now()
      RETURNING owner_id, plan, pending`,
    [id, ownerId, POLL_LEASE_SECONDS, planId],
  );
  if (claimed.rows[0]) return pollDevice(id, claimed.rows[0]);
  const { rows } = await pool.query<{ outcome: PlanAccountOutcome | null }>(
    `SELECT outcome FROM plan_account_sign_ins
      WHERE id = $1 AND owner_id = $2 AND plan = $3
        AND (outcome IS NOT NULL OR expires_at > now())`,
    [id, ownerId, planId],
  );
  return rows[0] ? (rows[0].outcome ?? 'pending') : 'expired';
}

async function pollDevice(id: string, row: Row): Promise<PlanAccountOutcome> {
  const pool = await database();
  try {
    const plan = accountPlan(row.plan);
    const pending = openPending(id, row);
    if (!plan || !('deviceCode' in pending)) throw new Error('not a code sign-in');
    let poll;
    try {
      poll = await pollDeviceToken(plan.account, pending.deviceCode);
    } catch (error) {
      // Only a refusal ends the attempt; a provider out of reach may come back.
      if (!(error instanceof PlanAccountProviderError) || !error.cause) throw error;
      poll = { status: 'slow-down' } as const;
    }
    if (poll.status === 'approved') {
      return await keepCredential(id, plan, pending.mode, poll.token);
    }
    if (poll.status === 'denied' || poll.status === 'expired') {
      await finish(pool, id, poll.status);
      return poll.status;
    }
    // RFC 8628: every slow_down adds five seconds for the rest of the attempt.
    await pool.query(
      `UPDATE plan_account_sign_ins SET poll_seconds = poll_seconds + $2::int,
              next_poll_at = now() + make_interval(secs => poll_seconds + $2::int)
        WHERE id = $1 AND outcome IS NULL`,
      [id, poll.status === 'slow-down' ? 5 : 0],
    );
    return 'pending';
  } catch (error) {
    log.warn('A code sign-in failed:', error);
    await finish(pool, id, 'failed');
    return 'failed';
  }
}

/**
 * Stop waiting. An attempt that already ended keeps its outcome, and one the
 * provider has answered (`pending` is taken out by then) runs to its end.
 */
export async function cancelPlanSignIn(
  ownerId: string,
  planId: string,
  id: string,
): Promise<PlanAccountOutcome> {
  const pool = await database();
  const { rowCount } = await pool.query(
    `DELETE FROM plan_account_sign_ins
      WHERE id = $1 AND owner_id = $2 AND plan = $3 AND pending IS NOT NULL`,
    [id, ownerId, planId],
  );
  return rowCount ? 'cancelled' : planSignInOutcome(ownerId, planId, id);
}
