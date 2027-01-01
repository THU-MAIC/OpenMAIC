/**
 * Lazy process-wide binding of the durable user-skill store.
 *
 * Lives in its own module so the runner's tool modules (`user-skills.ts`,
 * `skill-edit-tools.ts`, `create-skill.ts`) can import `getUserSkillStore` as a
 * cross-module binding — which is what lets tests point the whole tool surface
 * at a PGlite-backed store with a single module mock, exactly like the
 * reference product's `getDb()` seam.
 */
import { PgUserSkillStore, ensureUserSkillSchema } from '@openmaic/storage/skill/pg';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

import type {
  UserSkillPatchOpInput,
  UserSkillPatchOutcome,
  UserSkillRecord,
} from '@openmaic/storage';
import type { Queryable, WithTransaction } from '@openmaic/storage/skill/pg';
import type { Pool } from 'pg';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';
import { forwardOwnerWrite } from '@/lib/persistence/owner-merges';
import { bumpResourceRevision } from '@/lib/persistence/resource-revisions';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';

import { notifyDurableAgentEvent } from './event-notify-bus';

export type { Queryable, WithTransaction } from '@openmaic/storage/skill/pg';

type UserSkillInput = Parameters<PgUserSkillStore['create']>[1];

interface UserSkillStoreState {
  connectionString?: string;
  storePromise?: Promise<UserSkillStore>;
}

const USER_SKILL_STORE_STATE_KEY = Symbol.for('openmaic.agent-user-skill.store');
const globalState = globalThis as typeof globalThis & {
  [USER_SKILL_STORE_STATE_KEY]?: UserSkillStoreState;
};
const storeState = (globalState[USER_SKILL_STORE_STATE_KEY] ??= {});

/**
 * Adapt a node-postgres pool to the storage package's transaction contract.
 * Every transaction uses one checked-out client for its entire lifetime.
 */
export function nodePostgresTransaction(pool: Pool): WithTransaction {
  return async <T>(body: (queryable: Queryable) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await body(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
}

/**
 * The writes of an owner's skills on an open transaction that holds the owner's
 * identity lock. Each raises the skill's sequence number and answers it.
 */
export function userSkillWritesIn(tx: Queryable, ownerId: string) {
  const store = new PgUserSkillStore(tx, { withTransaction: (body) => body(tx) });
  const bump = (id: string) => bumpResourceRevision(tx, ownerId, 'skill', id);
  return {
    async create(input: UserSkillInput): Promise<{ skill: UserSkillRecord; seq: number }> {
      const skill = await store.create(ownerId, input);
      return { skill, seq: await bump(skill.id) };
    },
    async patch(
      ref: string,
      ops: readonly UserSkillPatchOpInput[],
    ): Promise<UserSkillPatchOutcome> {
      const outcome = await store.patch(ownerId, ref, ops);
      if (outcome.changed) await bump(outcome.skill.id);
      return outcome;
    },
    async delete(id: string): Promise<{ id: string; seq: number }> {
      await store.delete(ownerId, id);
      return { id, seq: await bump(id) };
    },
  };
}

/**
 * The store as an agent run uses it: a run whose owner was claimed since it
 * started writes for the account, and the owner's pages hear of each change.
 */
class RunUserSkillStore extends PgUserSkillStore {
  constructor(
    pool: Pool,
    private readonly inTransaction: WithTransaction,
  ) {
    super(pool, { withTransaction: inTransaction });
  }

  private write<T>(
    storedOwnerId: string,
    body: (writes: ReturnType<typeof userSkillWritesIn>) => Promise<T>,
  ): Promise<T> {
    return this.inTransaction(async (tx) => {
      // The owner's identity lock first: a claim that retires the owner comes
      // wholly before this write or wholly after it.
      const ownerId = await forwardOwnerWrite(tx, storedOwnerId);
      const result = await body(userSkillWritesIn(tx, ownerId));
      await notifyDurableAgentEvent(tx, { kind: 'owner-resources', ownerId });
      return result;
    });
  }

  override create(ownerId: string, input: UserSkillInput): Promise<UserSkillRecord> {
    return this.write(ownerId, async (writes) => (await writes.create(input)).skill);
  }

  override patch(
    ownerId: string,
    ref: string,
    ops: readonly UserSkillPatchOpInput[],
  ): Promise<UserSkillPatchOutcome> {
    return this.write(ownerId, (writes) => writes.patch(ref, ops));
  }
}

/** Without the writes that would change a skill unannounced. */
type UserSkillStore = Omit<PgUserSkillStore, 'delete' | 'mergeOwner'>;

async function createUserSkillStore(connectionString: string): Promise<UserSkillStore> {
  const { pool } = await getServerPersistenceProvider(connectionString);
  await withSchemaBootstrapLock(pool as unknown as ConnectableQueryable, ensureUserSkillSchema);
  return new RunUserSkillStore(pool, nodePostgresTransaction(pool));
}

/**
 * Return the process-wide user-skill store, initializing its schema lazily.
 * Failed initialization is cleared so a later request can retry after the
 * database becomes available. Its writes are an agent run's; a request writes
 * through `./user-skill-commands.ts`.
 */
export function getUserSkillStore(): Promise<UserSkillStore> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    return Promise.reject(new Error('Agent runtime requires DATABASE_URL'));
  }
  if (storeState.storePromise && storeState.connectionString === connectionString) {
    return storeState.storePromise;
  }

  storeState.connectionString = connectionString;
  const initialization = createUserSkillStore(connectionString).catch((error) => {
    if (storeState.storePromise === initialization) {
      storeState.storePromise = undefined;
      storeState.connectionString = undefined;
    }
    throw error;
  });
  storeState.storePromise = initialization;
  return initialization;
}
