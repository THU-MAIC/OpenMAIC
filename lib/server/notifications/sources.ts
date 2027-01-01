/**
 * The resources an owner's notifications name. Each says where its owner's
 * resources are now; `./owner-notifications.ts` finds out which of them moved.
 *
 * To add a resource: raise its `seq` in every transaction that changes it (its
 * own column, or `lib/persistence/resource-revisions.ts`), and list it here.
 */
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { OWNED_BY } from '@/lib/server/generation/run/store';
import { renderQueuePersistence, type JobKind } from '@/lib/server/render-queue/store';
import { IS_WORKBENCH_SESSION } from '@/lib/server/sessions/read';
import type { ResourceType } from '@/runtime/contract/schema/common';

export interface NotificationSource {
  readonly type: ResourceType;
  /**
   * A SELECT of `id` (text), `seq` (bigint) and `updated_at` (timestamptz, may
   * be null: it only orders what is announced together) of all the resources
   * of the owner `$1`. A deleted one has to stay in it, at a higher `seq`, for
   * its deletion to be announced.
   */
  readonly select: string;
  /**
   * What an owner's stream names when it first covers the resource.
   * `everything`: all the owner has. `changes`: only what changes from then
   * on, for a resource that is older than its notifications, whose old and
   * deleted ones are no news.
   */
  readonly startsWith: 'everything' | 'changes';
  /** Creates the tables `select` reads, where the server does not do so when it starts. */
  readonly provision?: () => Promise<unknown>;
}

const generations: NotificationSource = {
  type: 'generation',
  select: `SELECT id, seq, updated_at FROM generation_runs WHERE ${OWNED_BY('$1')} AND NOT starts_with(id, 'gen_vid_')`,
  startsWith: 'everything',
};

/**
 * The owner's own courses, not those a host adds to its library. A claim
 * changes `owner_id` itself, so the merge records need not be followed; doing
 * so would read the whole table. A deleted course keeps its rows.
 */
const courses: NotificationSource = {
  type: 'course',
  select: `SELECT meta.stage_id AS id, revision.rev AS seq, NULL::timestamptz AS updated_at
             FROM stage_meta meta
             JOIN document_stage_revision revision ON revision.stage_id = meta.stage_id
            WHERE meta.owner_id = $1`,
  startsWith: 'changes',
};

/** A resource that counts its changes in `resource_revisions`. */
const counted = (type: ResourceType): NotificationSource => ({
  type,
  select: `SELECT resource_id AS id, seq, updated_at FROM resource_revisions
            WHERE owner_id = $1 AND resource_type = '${type}'`,
  startsWith: 'changes',
});

/**
 * A conversation moves on with its summary, not with every event of its log,
 * so a long reply is announced when it starts and when it ends.
 */
const sessions: NotificationSource = {
  type: 'session',
  select: `SELECT id, summary_seq::bigint AS seq, activity_at AS updated_at FROM agent_sessions
            WHERE owner_id = $1 AND summary_seq > 0 AND ${IS_WORKBENCH_SESSION}`,
  startsWith: 'changes',
  provision: getAgentSessionStore,
};

/** The sources of the library, being uploaded or complete; the images found in one move with it. */
const materials: NotificationSource = {
  type: 'material',
  select: `SELECT id, rev AS seq, NULL::timestamptz AS updated_at FROM owner_material
            WHERE owner_id = $1 AND kind = 'source'`,
  startsWith: 'changes',
};

/** Jobs. An expired one is not named again: its snapshot says when that is. */
const jobs = (type: ResourceType, ...kinds: JobKind[]): NotificationSource => ({
  type,
  select: `SELECT id, seq, updated_at FROM render_jobs
            WHERE owner_id = $1 AND kind IN ('${kinds.join("','")}') AND options IS NOT NULL`,
  startsWith: 'changes',
  provision: renderQueuePersistence,
});

/** An owner has one set of model settings (`MODEL_SETTINGS_ID`); saving it raises its revision. */
const modelSettings: NotificationSource = {
  type: 'model-settings',
  select: `SELECT 'model-settings' AS id, revision::bigint AS seq, updated_at
             FROM workspace_model_config WHERE owner_id = $1`,
  startsWith: 'changes',
};

/** The owner has one of each, so its kind is its id. */
const ownerProfile = (type: 'profile' | 'preferences'): NotificationSource => ({
  type,
  select: `SELECT '${type}' AS id, ${type}_seq AS seq, updated_at FROM owner_profiles
            WHERE owner_id = $1 AND ${type}_seq > 0`,
  startsWith: 'changes',
});

export const NOTIFICATION_SOURCES: readonly NotificationSource[] = [
  generations,
  courses,
  counted('folder'),
  sessions,
  materials,
  counted('material-folder'),
  jobs('import', 'course-import'),
  jobs('export', 'export', 'video'),
  modelSettings,
  counted('skill'),
  counted('agent'),
  ownerProfile('profile'),
  ownerProfile('preferences'),
];
