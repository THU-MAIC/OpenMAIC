/**
 * Sign-ins in flight for token plans connected with an account
 * (`lib/server/plan-accounts`). A row lives for one attempt: it says who
 * started it, holds what finishing it needs (sealed with the instance secret)
 * and then its outcome, for the settings page that is waiting. The credential
 * itself is saved with the workspace's model configuration, never here.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

export const PLAN_ACCOUNT_SIGN_IN_MIGRATIONS: SchemaMigrationSet = {
  store: 'plan-account-sign-ins',
  migrations: [
    {
      version: 1,
      name: 'baseline',
      transaction: true,
      up: `
CREATE TABLE IF NOT EXISTS plan_account_sign_ins (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  pending JSONB,
  poll_seconds INTEGER,
  next_poll_at TIMESTAMPTZ,
  outcome TEXT,
  expires_at TIMESTAMPTZ NOT NULL
);`,
    },
  ],
};

export async function ensurePlanAccountSignInSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, PLAN_ACCOUNT_SIGN_IN_MIGRATIONS);
}

/** The claim step (`./owner-claims.ts`): a sign-in under way finishes for the account. */
export async function rekeyPlanAccountSignIns(
  tx: Queryable,
  fromOwnerId: string,
  toOwnerId: string,
): Promise<number> {
  const moved = await tx.query(
    'UPDATE plan_account_sign_ins SET owner_id = $2 WHERE owner_id = $1 RETURNING id',
    [fromOwnerId, toOwnerId],
  );
  return moved.rows.length;
}
