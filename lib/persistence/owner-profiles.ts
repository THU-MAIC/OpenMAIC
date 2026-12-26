/**
 * What a person tells about themselves and how they like their courses: the
 * `profile` and `preferences` of the Runtime contract, in one row per owner.
 * Each has a number of its own, which every change raises; 0 is before the
 * first one.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { encodeJson } from '@openmaic/storage/pg-json';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

import type { Preferences } from '@/runtime/contract/schema/preferences';
import type { Profile } from '@/runtime/contract/schema/profile';

export const OWNER_PROFILE_MIGRATIONS: SchemaMigrationSet = {
  store: 'owner-profiles',
  migrations: [
    {
      version: 1,
      name: 'baseline',
      transaction: true,
      up: `
CREATE TABLE IF NOT EXISTS owner_profiles (
  owner_id TEXT PRIMARY KEY,
  profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  profile_seq BIGINT NOT NULL DEFAULT 0,
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  preferences_seq BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`,
    },
  ],
};

export async function ensureOwnerProfileSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, OWNER_PROFILE_MIGRATIONS);
}

/** What the owner saved of each; what they never set is absent. */
export interface OwnerProfileParts {
  profile: Partial<Omit<Profile, 'seq'>>;
  preferences: Omit<Preferences, 'seq'>;
}

/** The names of the two parts are also those of their columns. */
export type OwnerProfilePart = keyof OwnerProfileParts;

/** The fields to change; one that is null is removed. */
export type OwnerProfileChange<Part extends OwnerProfilePart> = {
  [Field in keyof OwnerProfileParts[Part]]: OwnerProfileParts[Part][Field] | null;
};

export async function readOwnerProfilePart<Part extends OwnerProfilePart>(
  db: Queryable,
  ownerId: string,
  part: Part,
): Promise<{ seq: number; value: OwnerProfileParts[Part] }> {
  const { rows } = await db.query<{ value: OwnerProfileParts[Part]; seq: string }>(
    `SELECT ${part} AS value, ${part}_seq AS seq FROM owner_profiles WHERE owner_id = $1`,
    [ownerId],
  );
  const row = rows[0];
  return row ? { seq: Number(row.seq), value: row.value } : { seq: 0, value: {} };
}

/**
 * Change the fields `change` names and answer the new number, or null when the
 * part is not at `expectedSeq`: nothing is changed then.
 */
export async function updateOwnerProfilePart<Part extends OwnerProfilePart>(
  tx: Queryable,
  ownerId: string,
  part: Part,
  change: OwnerProfileChange<Part>,
  expectedSeq?: number,
): Promise<number | null> {
  await tx.query('INSERT INTO owner_profiles (owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [
    ownerId,
  ]);
  const removed = Object.entries(change).flatMap(([field, value]) =>
    value === null ? [field] : [],
  );
  const { rows } = await tx.query<{ seq: string }>(
    `UPDATE owner_profiles
        SET ${part} = (${part} || $2::jsonb) - $4::text[], ${part}_seq = ${part}_seq + 1, updated_at = now()
      WHERE owner_id = $1 AND ${part}_seq = COALESCE($3::bigint, ${part}_seq)
      RETURNING ${part}_seq AS seq`,
    [ownerId, encodeJson(change, `owner ${part}`), expectedSeq ?? null, removed],
  );
  return rows[0] ? Number(rows[0].seq) : null;
}

/**
 * The claim step (`./owner-claims.ts`): the anonymous owner's profile and its
 * preferences each move to the account unless the account has its own, which is
 * kept. The anonymous row goes either way. Answers whether anything moved.
 */
export async function rekeyOwnerProfile(
  tx: Queryable,
  fromOwnerId: string,
  toOwnerId: string,
): Promise<number> {
  const taken = await tx.query<{ profile_seq: string; preferences_seq: string }>(
    'SELECT profile_seq, preferences_seq FROM owner_profiles WHERE owner_id = $1 FOR UPDATE',
    [fromOwnerId],
  );
  if (taken.rows.length === 0) return 0;
  await tx.query('INSERT INTO owner_profiles (owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [
    toOwnerId,
  ]);
  let moved = 0;
  for (const part of ['profile', 'preferences'] as const) {
    const { rows } = await tx.query(
      `UPDATE owner_profiles account
          SET ${part} = claimed.${part}, ${part}_seq = claimed.${part}_seq, updated_at = now()
         FROM owner_profiles claimed
        WHERE account.owner_id = $2 AND account.${part}_seq = 0
          AND claimed.owner_id = $1 AND claimed.${part}_seq > 0
        RETURNING account.owner_id`,
      [fromOwnerId, toOwnerId],
    );
    if (rows.length > 0) moved = 1;
  }
  await tx.query('DELETE FROM owner_profiles WHERE owner_id = $1', [fromOwnerId]);
  return moved;
}
