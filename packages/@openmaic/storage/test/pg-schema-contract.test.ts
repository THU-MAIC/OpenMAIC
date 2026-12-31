import { describe, expect, it } from 'vitest';

import { AGENT_SESSION_PG_SCHEMA, ensureAgentSessionSchema } from '../src/agent-session/pg.js';
import { ASSET_PG_SCHEMA, ensureAssetSchema } from '../src/asset/pg.js';
import {
  DOCUMENT_PG_SCHEMA,
  ensureDocumentSchema,
  splitSqlStatements,
} from '../src/document/pg.js';
import { RUNTIME_PG_SCHEMA, ensureSchema } from '../src/runtime/pg.js';
import { USER_SKILL_PG_SCHEMA, ensureUserSkillSchema } from '../src/skill/pg.js';
import {
  AGENT_SESSION_MATERIAL_PG_SCHEMA,
  ensureAgentSessionMaterialSchema,
} from '../src/material/pg.js';
import type { Queryable } from '../src/runtime/pg.js';

/**
 * Golden pins for the PostgreSQL schemas this package exports.
 *
 * Both constants are public API. A deployment that provisions these tables with
 * its own migration tooling — rather than by calling `ensureDocumentSchema()` /
 * `ensureSchema()` — has to reproduce this DDL exactly for the ensure functions
 * to stay the intended no-op against an already-provisioned database.
 *
 * That coupling is invisible at runtime: every statement here is guarded by
 * `IF NOT EXISTS`, so PostgreSQL silently accepts whatever table already exists
 * under the name. A column type, a nullability, an index, or a FK action can
 * drift apart from a downstream migration without a single error being raised;
 * the first symptom is a store query failing in production, or — worse —
 * succeeding against the wrong types.
 *
 * These tests do not judge whether the DDL is correct. They make changing it
 * impossible to do by accident: any edit fails here and has to be made
 * deliberately, in the same change that tells consumers to migrate.
 *
 * Pinning the constants alone would leave a gap, because what a consumer has to
 * reproduce is not the constant but the statements the ensure functions run. So
 * each ensure function is also executed against a recording queryable and its
 * exact statement sequence is asserted, which keeps the two from drifting apart
 * through a change that touches only the function.
 */

const EXPECTED_DOCUMENT_PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS document_folders (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  created_at DOUBLE PRECISION NOT NULL,
  updated_at DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, normalized_name)
);

ALTER TABLE document_folders
  ADD COLUMN IF NOT EXISTS folder_order DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS document_folders_owner_order_idx
  ON document_folders (owner_id, folder_order, id);

CREATE TABLE IF NOT EXISTS document_stages (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  interactive_mode BOOLEAN,
  task_engine_mode BOOLEAN,
  created_at DOUBLE PRECISION NOT NULL,
  updated_at DOUBLE PRECISION NOT NULL,
  folder_id TEXT,
  data JSONB NOT NULL
);

ALTER TABLE document_stages
  ADD COLUMN IF NOT EXISTS folder_id TEXT;

CREATE INDEX IF NOT EXISTS document_stages_folder_idx
  ON document_stages (folder_id, id) WHERE folder_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS document_scenes (
  stage_id TEXT NOT NULL REFERENCES document_stages(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  scene_order DOUBLE PRECISION NOT NULL,
  data JSONB NOT NULL,
  PRIMARY KEY (stage_id, id)
);

CREATE INDEX IF NOT EXISTS document_scenes_stage_order_idx
  ON document_scenes (stage_id, scene_order, id);

CREATE TABLE IF NOT EXISTS document_outlines (
  stage_id TEXT PRIMARY KEY REFERENCES document_stages(id) ON DELETE CASCADE,
  data JSONB NOT NULL
);

-- Per-scene monotonic revision signal, at the DB layer (ported from the
-- reference implementation's migration 0071).
--
-- WHY THE DB LAYER: course content has several write seams that share no
-- application-level signal (HTTP routes, agent tools, jobs, migration
-- scripts, manual psql). Only a trigger can make "wrote but never signaled"
-- unexpressible. These companion tables and triggers keep a monotonic
-- per-stage revision and a per-scene revision on every insert/update/delete
-- of document_stages / document_scenes. Companion tables instead of columns
-- keep the document tables' authoritative DDL untouched.
--
-- LOCK ORDER INVARIANT: the scene trigger bumps document_stage_revision (SR)
-- BEFORE document_scene_revision (SCR) — the same order saveDocument uses
-- (stage upsert first, then per-scene upserts). Any future code that writes
-- these two companion tables must take SR before SCR, or the deadlock (40P01)
-- between concurrent stage-first and scene-first writers comes back.
--
-- NOTIFY: each bump emits a JSON route {kind:'stage',stageId} on the
-- agent-event wakeup channel (the same channel the reference's agent event
-- notify bus LISTENs on), so a stage notification wakes exactly the
-- subscribers listening for that stage. The payload is built with
-- json_build_object — never hand-concatenated, because a stageId containing
-- quotes or backslashes would yield invalid JSON.
--
-- NOTIFY SUPPRESSION SWITCH: both triggers check
-- current_setting('openmaic.suppress_stage_notify', true) before pg_notify.
-- Batch/backfill writers MUST run SET LOCAL openmaic.suppress_stage_notify =
-- 'on' inside each batch transaction: the revision still bumps, only the
-- notification is skipped. NOTE: SET LOCAL outside a transaction block only
-- emits a warning and has NO effect.
--
-- TRUNCATE DOES NOT FIRE ROW TRIGGERS: a TRUNCATE reset of document_scenes /
-- document_stages leaves the companion revision rows behind, so any TRUNCATE
-- reset must also truncate document_scene_revision and
-- document_stage_revision.
--
-- IDEMPOTENT BY CONSTRUCTION: CREATE TABLE IF NOT EXISTS, CREATE OR REPLACE
-- FUNCTION, DROP TRIGGER IF EXISTS — replayable in any environment.

CREATE TABLE IF NOT EXISTS document_stage_revision (
  stage_id TEXT PRIMARY KEY NOT NULL,
  rev BIGINT DEFAULT 0 NOT NULL
);

CREATE TABLE IF NOT EXISTS document_scene_revision (
  stage_id TEXT NOT NULL,
  scene_id TEXT NOT NULL,
  rev BIGINT DEFAULT 0 NOT NULL,
  CONSTRAINT document_scene_revision_pkey PRIMARY KEY (stage_id, scene_id)
);

CREATE OR REPLACE FUNCTION openmaic_bump_scene_revision() RETURNS trigger AS $$
DECLARE
  v_stage_id text;
  v_scene_id text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_stage_id := OLD.stage_id;
    v_scene_id := OLD.id;
  ELSE
    v_stage_id := NEW.stage_id;
    v_scene_id := NEW.id;
  END IF;
  -- LOCK ORDER INVARIANT: SR row BEFORE the SCR row (see the header comment).
  INSERT INTO document_stage_revision (stage_id, rev)
  VALUES (v_stage_id, 1)
  ON CONFLICT (stage_id) DO UPDATE SET rev = document_stage_revision.rev + 1;
  INSERT INTO document_scene_revision (stage_id, scene_id, rev)
  VALUES (v_stage_id, v_scene_id, 1)
  ON CONFLICT (stage_id, scene_id) DO UPDATE SET rev = document_scene_revision.rev + 1;
  IF coalesce(current_setting('openmaic.suppress_stage_notify', true), '') <> 'on' THEN
    PERFORM pg_notify('openmaic_agent_event_wakeup', json_build_object('kind', 'stage', 'stageId', v_stage_id)::text);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION openmaic_bump_stage_revision() RETURNS trigger AS $$
DECLARE
  v_stage_id text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_stage_id := OLD.id;
  ELSE
    v_stage_id := NEW.id;
  END IF;
  INSERT INTO document_stage_revision (stage_id, rev)
  VALUES (v_stage_id, 1)
  ON CONFLICT (stage_id) DO UPDATE SET rev = document_stage_revision.rev + 1;
  IF coalesce(current_setting('openmaic.suppress_stage_notify', true), '') <> 'on' THEN
    PERFORM pg_notify('openmaic_agent_event_wakeup', json_build_object('kind', 'stage', 'stageId', v_stage_id)::text);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS openmaic_scene_revision_trigger ON document_scenes;

CREATE TRIGGER openmaic_scene_revision_trigger
AFTER INSERT OR UPDATE OR DELETE ON document_scenes
FOR EACH ROW EXECUTE FUNCTION openmaic_bump_scene_revision();

DROP TRIGGER IF EXISTS openmaic_stage_revision_trigger ON document_stages;

CREATE TRIGGER openmaic_stage_revision_trigger
AFTER INSERT OR UPDATE OR DELETE ON document_stages
FOR EACH ROW EXECUTE FUNCTION openmaic_bump_stage_revision();

-- Document ownership is not recorded here: a host keeps it in its own
-- relation (see DocumentOwnershipRelation). An installation created before
-- that keeps its owner_id column for one release -- so a rollback still finds
-- it, and a host can copy it into its relation first -- but nothing reads or
-- writes it any more, and the next release drops it. A NOT NULL or a default
-- a host added to it would fail or mislabel every new document, so both are
-- relaxed. The catalog is asked first, and each ALTER runs only when it has
-- something to change: an ALTER naming a column that is not there is an error,
-- and one with nothing to change would still take an exclusive table lock on
-- every boot. The indexes below served only the column.
DO $document_stages_owner_retirement$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_attribute
     WHERE attrelid = to_regclass('document_stages')
       AND attname = 'owner_id'
       AND NOT attisdropped
       AND attnotnull
  ) THEN
    ALTER TABLE document_stages ALTER COLUMN owner_id DROP NOT NULL;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_attribute
     WHERE attrelid = to_regclass('document_stages')
       AND attname = 'owner_id'
       AND NOT attisdropped
       AND atthasdef
  ) THEN
    ALTER TABLE document_stages ALTER COLUMN owner_id DROP DEFAULT;
  END IF;
END
$document_stages_owner_retirement$;

DROP INDEX IF EXISTS document_stages_owner_idx;

DROP INDEX IF EXISTS document_stages_owner_folder_idx;
`;

const EXPECTED_RUNTIME_PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_sessions (
  id TEXT PRIMARY KEY,
  stage_id TEXT NOT NULL,
  learner_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS runtime_sessions_stage_learner_idx
  ON runtime_sessions (stage_id, learner_key);
CREATE INDEX IF NOT EXISTS runtime_sessions_learner_idx
  ON runtime_sessions (learner_key);

CREATE TABLE IF NOT EXISTS runtime_records (
  id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL CHECK (seq >= 0),
  scene_id TEXT,
  created_at TEXT NOT NULL,
  data JSONB NOT NULL,
  CONSTRAINT runtime_records_session_seq_unique UNIQUE (session_id, seq)
);

CREATE INDEX IF NOT EXISTS runtime_records_session_scene_idx
  ON runtime_records (session_id, scene_id);
`;

const EXPECTED_AGENT_SESSION_PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_sessions (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  prompt              TEXT NOT NULL,
  title               TEXT,
  title_state         TEXT NOT NULL DEFAULT 'manual',
  stage_id            TEXT NOT NULL,
  active_stage_id     TEXT,
  skill_id            TEXT,
  origin              TEXT,
  existing_course     BOOLEAN NOT NULL DEFAULT FALSE,
  status              TEXT NOT NULL DEFAULT 'queued',
  attempt             INTEGER NOT NULL DEFAULT 0,
  delivered_user_message_seq INTEGER NOT NULL DEFAULT 0,
  lease_worker_id     TEXT,
  lease_worker_pid    INTEGER,
  lease_heartbeat_at  BIGINT,
  cancel_requested_at BIGINT,
  error               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ,
  CONSTRAINT agent_sessions_attempt_nonnegative CHECK (attempt >= 0),
  CONSTRAINT agent_sessions_title_state_known
    CHECK (title_state IN ('pending','automatic','manual')),
  CONSTRAINT agent_sessions_status_known
    CHECK (status IN ('queued','running','succeeded','failed','cancelled'))
);

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS delivered_user_message_seq INTEGER NOT NULL DEFAULT 0;

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS title TEXT;

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS title_state TEXT NOT NULL DEFAULT 'manual';

DO $agent_session_title_state_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_sessions'::regclass
      AND conname = 'agent_sessions_title_state_known'
  ) THEN
    LOCK TABLE agent_sessions IN ACCESS EXCLUSIVE MODE;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'agent_sessions'::regclass
        AND conname = 'agent_sessions_title_state_known'
    ) THEN
      ALTER TABLE agent_sessions
        ADD CONSTRAINT agent_sessions_title_state_known
        CHECK (title_state IN ('pending','automatic','manual'))
        NOT VALID;
    END IF;
  END IF;
END
$agent_session_title_state_constraint$;

DO $agent_session_title_state_validation$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_sessions'::regclass
      AND conname = 'agent_sessions_title_state_known'
      AND NOT convalidated
  ) THEN
    ALTER TABLE agent_sessions
      VALIDATE CONSTRAINT agent_sessions_title_state_known;
  END IF;
END
$agent_session_title_state_validation$;

CREATE INDEX IF NOT EXISTS agent_sessions_status_live_idx
  ON agent_sessions (status, created_at) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS agent_sessions_owner_live_idx
  ON agent_sessions (owner_id, created_at) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_session_events (
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  ts         BIGINT NOT NULL,
  attempt    INTEGER NOT NULL,
  type       TEXT NOT NULL,
  data       JSONB,
  PRIMARY KEY (session_id, seq),
  CONSTRAINT agent_session_events_seq_positive CHECK (seq > 0)
);

CREATE TABLE IF NOT EXISTS agent_session_entries (
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  entry_id   TEXT NOT NULL,
  parent_id  TEXT,
  type       TEXT NOT NULL,
  data       JSONB NOT NULL,
  ts         TIMESTAMPTZ NOT NULL,
  attempt    INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq),
  CONSTRAINT agent_session_entries_entry_id_unique UNIQUE (session_id, entry_id),
  CONSTRAINT agent_session_entries_parent_fk
    FOREIGN KEY (session_id, parent_id)
    REFERENCES agent_session_entries (session_id, entry_id)
);

CREATE INDEX IF NOT EXISTS agent_session_entries_type_idx
  ON agent_session_entries (session_id, type, seq);

CREATE TABLE IF NOT EXISTS agent_owner_session_event_counters (
  owner_id TEXT PRIMARY KEY,
  n        BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT agent_owner_session_event_counters_nonnegative CHECK (n >= 0)
);

CREATE TABLE IF NOT EXISTS agent_owner_session_events (
  owner_id   TEXT NOT NULL,
  id         BIGINT NOT NULL,
  ts         BIGINT NOT NULL,
  session_id TEXT NOT NULL,
  type       TEXT NOT NULL,
  status     TEXT,
  attempt    INTEGER,
  data       JSONB NOT NULL,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT agent_owner_session_events_type_known_v2 CHECK (type IN
    ('session_created','session_status','session_deleted',
     'session_active_stage','session_cancel_requested','session_title')),
  CONSTRAINT agent_owner_session_events_status_known CHECK (status IS NULL OR status IN
    ('queued','running','succeeded','failed','cancelled')),
  CONSTRAINT agent_owner_session_events_attempt_nonnegative
    CHECK (attempt IS NULL OR attempt >= 0)
);

CREATE TABLE IF NOT EXISTS agent_session_urls (
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  source     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, url),
  CONSTRAINT agent_session_urls_source_known CHECK (source IN ('user','web_search'))
);

CREATE INDEX IF NOT EXISTS agent_session_urls_session_created_idx
  ON agent_session_urls (session_id, created_at);

DO $agent_session_owner_event_type_constraint$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_owner_session_events'::regclass
      AND conname = 'agent_owner_session_events_type_known'::name
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_owner_session_events'::regclass
      AND conname = 'agent_owner_session_events_type_known_v2'
  ) THEN
    LOCK TABLE agent_owner_session_events IN ACCESS EXCLUSIVE MODE;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'agent_owner_session_events'::regclass
        AND conname = 'agent_owner_session_events_type_known_v2'
    ) THEN
      ALTER TABLE agent_owner_session_events
        ADD CONSTRAINT agent_owner_session_events_type_known_v2 CHECK (type IN
          ('session_created','session_status','session_deleted',
           'session_active_stage','session_cancel_requested','session_title'))
        NOT VALID;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'agent_owner_session_events'::regclass
        AND conname = 'agent_owner_session_events_type_known'::name
    ) THEN
      ALTER TABLE agent_owner_session_events
        DROP CONSTRAINT agent_owner_session_events_type_known;
    END IF;
  END IF;
END
$agent_session_owner_event_type_constraint$;

-- Installing the superset above is a catalog-only operation while the short
-- ACCESS EXCLUSIVE lock is held. Validate separately so PostgreSQL scans an
-- existing projection table under VALIDATE CONSTRAINT's weaker lock instead.
-- Once validated, later initializers avoid taking that table lock altogether.
DO $agent_session_owner_event_type_validation$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agent_owner_session_events'::regclass
      AND conname = 'agent_owner_session_events_type_known_v2'
      AND NOT convalidated
  ) THEN
    ALTER TABLE agent_owner_session_events
      VALIDATE CONSTRAINT agent_owner_session_events_type_known_v2;
  END IF;
END
$agent_session_owner_event_type_validation$;
ALTER TABLE agent_sessions ADD COLUMN IF NOT EXISTS locale TEXT;
ALTER TABLE agent_sessions ADD COLUMN IF NOT EXISTS open_question_seq INTEGER;

UPDATE agent_sessions s
SET open_question_seq = pending.seq
FROM (
  SELECT question.session_id, max(question.seq) AS seq
  FROM agent_session_events question
  WHERE question.type = 'user_question'
    AND NOT EXISTS (
      SELECT 1 FROM agent_session_events answer
      WHERE answer.session_id = question.session_id
        AND answer.seq > question.seq
        AND answer.type = 'user_message'
        AND length(btrim(COALESCE(answer.data->>'text', ''))) > 0
    )
  GROUP BY question.session_id
) pending
WHERE s.id = pending.session_id AND s.open_question_seq IS NULL;

CREATE TABLE IF NOT EXISTS agent_runner_workers (
  worker_id      TEXT PRIMARY KEY,
  max_concurrent INTEGER NOT NULL,
  active_count   INTEGER NOT NULL DEFAULT 0,
  draining       BOOLEAN NOT NULL DEFAULT FALSE,
  heartbeat_at   BIGINT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT agent_runner_workers_counts_nonnegative
    CHECK (max_concurrent >= 0 AND active_count >= 0)
);

CREATE INDEX IF NOT EXISTS agent_runner_workers_live_idx
  ON agent_runner_workers (heartbeat_at) WHERE NOT draining;

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS summary_seq INTEGER NOT NULL DEFAULT 0;

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS activity_at TIMESTAMPTZ;

UPDATE agent_sessions SET activity_at = updated_at WHERE activity_at IS NULL;

ALTER TABLE agent_sessions
  ALTER COLUMN activity_at SET DEFAULT now(),
  ALTER COLUMN activity_at SET NOT NULL;

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS execution_policy JSONB
    CHECK (execution_policy IS NULL OR (
      jsonb_typeof(execution_policy) = 'object'
      AND jsonb_typeof(execution_policy->'operationId') = 'string'
      AND length(btrim(execution_policy->>'operationId')) > 0
      AND jsonb_typeof(execution_policy->'authorizationRef') = 'string'
      AND length(btrim(execution_policy->>'authorizationRef')) > 0
      AND jsonb_typeof(execution_policy->'policy') = 'string'
      AND length(btrim(execution_policy->>'policy')) > 0
      AND NOT existing_course AND execution_policy->>'mode' = 'create'
      AND skill_id IS NULL AND title_state = 'manual'
    ) IS TRUE);

CREATE UNIQUE INDEX IF NOT EXISTS agent_sessions_operation_idx
  ON agent_sessions (owner_id, (execution_policy->>'operationId'))
  WHERE execution_policy IS NOT NULL;

CREATE OR REPLACE FUNCTION openmaic_guard_course_task() RETURNS trigger AS $$
BEGIN
  IF NEW.execution_policy IS DISTINCT FROM OLD.execution_policy OR
     (NEW.owner_id, NEW.stage_id, NEW.prompt) IS DISTINCT FROM
     (OLD.owner_id, OLD.stage_id, OLD.prompt) THEN
    RAISE EXCEPTION 'Immutable course task';
  END IF;
  IF NEW.deleted_at IS NOT NULL OR
     (OLD.status IN ('succeeded','failed','cancelled') AND NEW.status <> OLD.status) THEN
    RETURN NULL;
  END IF;
  -- Skip lease updates from workers that cannot enforce the binding,
  -- including a takeover, even if the worker checked schema versions recently.
  IF NEW.lease_worker_id IS NOT NULL AND NEW.lease_worker_id IS DISTINCT FROM OLD.lease_worker_id
     AND current_setting('openmaic.course_task_claim', true) IS DISTINCT FROM NEW.id THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS openmaic_course_task_guard ON agent_sessions;
CREATE TRIGGER openmaic_course_task_guard
  BEFORE UPDATE ON agent_sessions FOR EACH ROW
  WHEN (OLD.execution_policy IS NOT NULL OR NEW.execution_policy IS NOT NULL)
  EXECUTE FUNCTION openmaic_guard_course_task();

CREATE OR REPLACE FUNCTION openmaic_guard_course_message() RETURNS trigger AS $$
DECLARE
  parent regclass;
  opening text;
  posted boolean;
BEGIN
  -- A custom event table can share its schema with the default store. Follow
  -- its actual session foreign key rather than guessing the parent table name.
  SELECT confrelid::regclass INTO STRICT parent FROM pg_constraint
    WHERE conrelid = TG_RELID AND contype = 'f'
      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
                         WHERE attrelid = TG_RELID AND attname = 'session_id')];
  EXECUTE format('SELECT prompt FROM %s WHERE id = $1 AND execution_policy IS NOT NULL FOR UPDATE', parent)
    INTO opening USING NEW.session_id;
  IF opening IS NULL THEN RETURN NEW; END IF;
  EXECUTE format('SELECT EXISTS (SELECT FROM %s WHERE session_id = $1 AND type = ''user_message'')',
                 TG_RELID::regclass) INTO posted USING NEW.session_id;
  IF NEW.type <> 'user_message' OR posted OR NEW.data->>'text' IS DISTINCT FROM opening
     OR NEW.data ?| ARRAY['materials','elementRefs','courseRefs','questionAnswer'] THEN
    RAISE EXCEPTION 'Only the opening text is allowed in a course task';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS openmaic_course_message_guard ON agent_session_events;
CREATE TRIGGER openmaic_course_message_guard
  BEFORE INSERT ON agent_session_events FOR EACH ROW
  WHEN (NEW.type IN ('user_message','user_question'))
  EXECUTE FUNCTION openmaic_guard_course_message();
`;

const EXPECTED_USER_SKILL_PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_user_skill (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT agent_user_skill_version_check CHECK (version = 1),
  CONSTRAINT agent_user_skill_name_check
    CHECK (name ~ '^my-[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(name) <= 64),
  CONSTRAINT agent_user_skill_title_check CHECK (length(title) BETWEEN 1 AND 80),
  CONSTRAINT agent_user_skill_description_check
    CHECK (length(description) BETWEEN 1 AND 500 AND description !~ '[\r\n]'),
  CONSTRAINT agent_user_skill_content_check CHECK (octet_length(content) BETWEEN 1 AND 65536)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_user_skill_owner_name_unique
  ON agent_user_skill (owner_id, name) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_agent_user_skill_owner
  ON agent_user_skill (owner_id, created_at) WHERE deleted_at IS NULL;
`;

const EXPECTED_AGENT_SESSION_MATERIAL_PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_session_materials (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  title         TEXT,
  owner_material_id TEXT,
  source_url    TEXT,
  text_asset_id TEXT,
  raw_asset_id  TEXT,
  text_chars    INTEGER NOT NULL DEFAULT 0,
  derived_from  TEXT REFERENCES agent_session_materials(id) ON DELETE CASCADE,
  extraction_status TEXT NOT NULL DEFAULT 'done',
  extraction_attempts INTEGER NOT NULL DEFAULT 0,
  extraction_error TEXT,
  extraction_stats JSONB,
  extractor_version TEXT,
  extraction_lease_worker_id TEXT,
  extraction_lease_worker_pid INTEGER,
  extraction_lease_heartbeat_at BIGINT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT agent_session_materials_kind_known CHECK (kind IN
    ('source','extraction','transcript','audio-track','image','web')),
  CONSTRAINT agent_session_materials_text_chars_nonnegative CHECK (text_chars >= 0)
  ,CONSTRAINT agent_session_materials_extraction_status_known CHECK (extraction_status IN
    ('idle','pending','running','done','failed'))
  ,CONSTRAINT agent_session_materials_extraction_attempts_nonnegative CHECK (extraction_attempts >= 0)
);

ALTER TABLE agent_session_materials ADD COLUMN IF NOT EXISTS owner_material_id TEXT;

CREATE INDEX IF NOT EXISTS agent_session_materials_session_created_idx
  ON agent_session_materials (session_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS agent_session_materials_session_owner_material_idx
  ON agent_session_materials (session_id, owner_material_id)
  WHERE owner_material_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_session_materials_extraction_queue_idx
  ON agent_session_materials (created_at)
  WHERE kind = 'source' AND extraction_status IN ('pending','running');

ALTER TABLE agent_session_materials ADD COLUMN IF NOT EXISTS extraction_reason_code TEXT;`;

/** Records the statements an ensure function actually issues. */
function recordingQueryable(): { statements: string[]; queryable: Queryable } {
  const statements: string[] = [];
  return {
    statements,
    queryable: {
      async query<TRow extends Record<string, unknown>>(text: string) {
        statements.push(text);
        // The migration runner's lock is granted; every other query answers
        // no rows, so the runner sees nothing recorded and applies everything.
        if (text.includes('pg_try_advisory_lock'))
          return { rows: [{ locked: true }] as unknown as TRow[] };
        return { rows: [] as TRow[] };
      },
    },
  };
}

/**
 * The schema statements among those an ensure function issued: everything but
 * the migration runner's own bookkeeping (its lock, its record table, and the
 * transaction around each migration). The recording queryable answers every
 * query with no rows, so the runner sees a database with no recorded
 * versions and applies every migration.
 */
function schemaStatements(statements: string[]): string[] {
  return statements.filter(
    (statement) =>
      !/pg_(try_)?advisory_(un)?lock|openmaic_schema_migrations|schema_migration_probe/.test(
        statement,
      ) &&
      statement !== 'BEGIN' &&
      statement !== 'COMMIT',
  );
}

function statementsOf(schema: string): string[] {
  // Same splitter the ensure functions run: plain `split(';')` would carve the
  // dollar-quoted plpgsql trigger bodies into bogus statements.
  return splitSqlStatements(schema);
}

describe('agent-session constraint migrations', () => {
  it('guards title-state installation and validates it in a separate statement', () => {
    const statements = statementsOf(AGENT_SESSION_PG_SCHEMA);
    const installIndex = statements.findIndex((statement) =>
      statement.includes('$agent_session_title_state_constraint$'),
    );
    const validationIndex = statements.findIndex((statement) =>
      statement.includes('$agent_session_title_state_validation$'),
    );
    const install = statements[installIndex] ?? '';
    const validation = statements[validationIndex] ?? '';

    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(install.indexOf('IF NOT EXISTS')).toBeLessThan(
      install.indexOf('LOCK TABLE agent_sessions IN ACCESS EXCLUSIVE MODE'),
    );
    expect(install).toMatch(/ADD CONSTRAINT agent_sessions_title_state_known[\s\S]*NOT VALID/);
    expect(validationIndex).toBeGreaterThan(installIndex);
    expect(validation).toContain('AND NOT convalidated');
    expect(validation).toMatch(
      /ALTER TABLE agent_sessions\s+VALIDATE CONSTRAINT agent_sessions_title_state_known/,
    );
  });

  it('installs without a locked scan, then conditionally validates in a separate statement', () => {
    const statements = statementsOf(AGENT_SESSION_PG_SCHEMA);
    const installIndex = statements.findIndex((statement) =>
      statement.includes('$agent_session_owner_event_type_constraint$'),
    );
    const validationIndex = statements.findIndex((statement) =>
      statement.includes('$agent_session_owner_event_type_validation$'),
    );
    const install = statements[installIndex] ?? '';
    const validation = statements[validationIndex] ?? '';
    const addIndex = install.indexOf('ADD CONSTRAINT agent_owner_session_events_type_known_v2');
    const notValidIndex = install.indexOf('NOT VALID', addIndex);
    const dropIndex = install.indexOf(
      'DROP CONSTRAINT agent_owner_session_events_type_known',
      addIndex,
    );

    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(addIndex).toBeGreaterThanOrEqual(0);
    expect(notValidIndex).toBeGreaterThan(addIndex);
    expect(dropIndex).toBeGreaterThan(notValidIndex);
    expect(validationIndex).toBeGreaterThan(installIndex);
    expect(validation).toContain('AND NOT convalidated');
    expect(validation).toMatch(
      /ALTER TABLE agent_owner_session_events\s+VALIDATE CONSTRAINT agent_owner_session_events_type_known_v2/,
    );
  });
});

/**
 * The asset schema is an ARRAY of one-statement strings rather than one DDL
 * string, because its statements must reach PGlite one at a time. It gets its
 * own pin for that reason alone; the obligations are identical to the ones the
 * shared block below asserts.
 */
const EXPECTED_ASSET_PG_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS asset_blobs (
     content_hash TEXT PRIMARY KEY,
     byte_size BIGINT NOT NULL,
     bytes BYTEA,
     unreferenced_at TIMESTAMPTZ
   )`,
  `CREATE TABLE IF NOT EXISTS asset_entries (
     id TEXT PRIMARY KEY,
     principal TEXT NOT NULL,
     content_hash TEXT NOT NULL REFERENCES asset_blobs(content_hash),
     mime TEXT NOT NULL,
     meta JSONB NOT NULL,
     revision INTEGER NOT NULL DEFAULT 1,
     created_at DOUBLE PRECISION NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS asset_entries_principal_idx
     ON asset_entries (principal, id)`,
  `CREATE INDEX IF NOT EXISTS asset_entries_content_hash_idx
     ON asset_entries (content_hash)`,
  `CREATE INDEX IF NOT EXISTS asset_blobs_unreferenced_idx
     ON asset_blobs (unreferenced_at) WHERE unreferenced_at IS NOT NULL`,
  `ALTER TABLE asset_entries
     ADD COLUMN IF NOT EXISTS committed_at TIMESTAMPTZ`,
  `ALTER TABLE asset_entries
     ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`,
  `ALTER TABLE asset_entries
     ADD COLUMN IF NOT EXISTS unreferenced_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS document_asset_refs (
     stage_id TEXT NOT NULL,
     scope TEXT NOT NULL CHECK (scope IN ('stage', 'scene')),
     scene_id TEXT NOT NULL,
     asset_id TEXT NOT NULL REFERENCES asset_entries(id) ON DELETE CASCADE,
     PRIMARY KEY (stage_id, scope, scene_id, asset_id)
   )`,
  `CREATE INDEX IF NOT EXISTS document_asset_refs_asset_idx
     ON document_asset_refs (asset_id)`,
  `CREATE INDEX IF NOT EXISTS asset_entries_expires_idx
     ON asset_entries (expires_at) WHERE expires_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS asset_entries_unreferenced_idx
     ON asset_entries (unreferenced_at) WHERE unreferenced_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS asset_entries_legacy_idx
     ON asset_entries (id) WHERE committed_at IS NULL AND expires_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS asset_reference_tracking (
     singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
     enabled_at TIMESTAMPTZ NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS document_asset_withdrawals (
     stage_id TEXT NOT NULL PRIMARY KEY,
     withdrawn_at TIMESTAMPTZ NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS asset_root_refs (
     root_kind TEXT NOT NULL,
     root_id TEXT NOT NULL,
     asset_id TEXT NOT NULL REFERENCES asset_entries(id) ON DELETE CASCADE,
     PRIMARY KEY (root_kind, root_id, asset_id)
   )`,
  `CREATE INDEX IF NOT EXISTS asset_root_refs_asset_idx
     ON asset_root_refs (asset_id)`,
  `ALTER TABLE asset_reference_tracking
     ADD COLUMN IF NOT EXISTS rule_version INTEGER NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS asset_blob_stages (
     id TEXT PRIMARY KEY,
     content_hash TEXT NOT NULL REFERENCES asset_blobs(content_hash) ON DELETE CASCADE,
     expires_at TIMESTAMPTZ NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS asset_blob_stages_content_hash_idx
     ON asset_blob_stages (content_hash)`,
  `CREATE INDEX IF NOT EXISTS asset_blob_stages_expires_idx
     ON asset_blob_stages (expires_at)`,
];

const EXPECTED_PREFIXED_BYTES = [
  `CREATE TABLE IF NOT EXISTS asset_prefixed_bytes (
     prefix TEXT NOT NULL,
     key TEXT NOT NULL,
     bytes BYTEA NOT NULL,
     PRIMARY KEY (prefix, key)
   )`,
];

const EXPECTED_ASSET_PG_SCHEMA_WITH_PREFIXED: readonly string[] = [
  ...EXPECTED_ASSET_PG_SCHEMA,
  ...EXPECTED_PREFIXED_BYTES,
];

const EXPECTED_RETAINED_ASSETS_UPGRADE = [
  'ALTER TABLE document_asset_refs DROP CONSTRAINT document_asset_refs_scope_check',
  `ALTER TABLE document_asset_refs ADD CONSTRAINT document_asset_refs_scope_check
 CHECK (scope IN ('stage', 'scene', 'retained'))`,
];

describe('ASSET_PG_SCHEMA is a pinned contract', () => {
  it('is exactly what ensureAssetSchema provisions', async () => {
    const { statements, queryable } = recordingQueryable();
    await ensureAssetSchema(queryable);

    expect(schemaStatements(statements)).toEqual([
      ...EXPECTED_ASSET_PG_SCHEMA,
      ...EXPECTED_RETAINED_ASSETS_UPGRADE,
      ...EXPECTED_PREFIXED_BYTES,
    ]);
  });

  it('reissues the same statements where no version is recorded', async () => {
    const { statements, queryable } = recordingQueryable();
    await ensureAssetSchema(queryable);
    await ensureAssetSchema(queryable);

    expect(schemaStatements(statements)).toEqual([
      ...EXPECTED_ASSET_PG_SCHEMA,
      ...EXPECTED_RETAINED_ASSETS_UPGRADE,
      ...EXPECTED_PREFIXED_BYTES,
      ...EXPECTED_ASSET_PG_SCHEMA,
      ...EXPECTED_RETAINED_ASSETS_UPGRADE,
      ...EXPECTED_PREFIXED_BYTES,
    ]);
  });

  it('matches the published DDL verbatim', () => {
    // A failure here is not a broken test: it means the schema changed. Update
    // this pin in the same change, and treat it as a breaking change for any
    // deployment that provisions these tables through its own migrations.
    expect(ASSET_PG_SCHEMA).toEqual(EXPECTED_ASSET_PG_SCHEMA_WITH_PREFIXED);
  });

  it('keeps every statement guarded, single, and PGlite-compatible', () => {
    expect(ASSET_PG_SCHEMA.length).toBeGreaterThan(0);
    for (const statement of ASSET_PG_SCHEMA) {
      // One statement per entry: the ensure function issues them individually,
      // so an embedded semicolon would send two statements as one query.
      expect(statement.includes(';'), `not a single statement: ${statement}`).toBe(false);
      const sql = statement.trim();
      // The open-question backfill only fills rows still NULL, from the same
      // event-log rule the append path maintains, so a replay changes nothing.
      const openQuestionBackfill =
        /^UPDATE agent_sessions s\s+SET open_question_seq = pending\.seq\s/.test(sql) &&
        /AND s\.open_question_seq IS NULL$/.test(sql);
      expect(
        /^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /.test(sql) ||
          openQuestionBackfill ||
          /^ALTER TABLE [a-z_]+\s+ADD COLUMN IF NOT EXISTS /.test(sql),
        `ASSET_PG_SCHEMA statement is not an idempotent create or additive migration: ${statement}`,
      ).toBe(true);
    }
  });

  it('keys the reference table on a scope column rather than a reserved scene id', () => {
    // The stage-level and scene-level rows must be distinguishable by a column
    // the document cannot forge. Keying on `scene_id` alone would let a scene
    // whose id equals the stage sentinel share a key with the stage's rows,
    // and the scope written second would delete the other's.
    const refs = ASSET_PG_SCHEMA.find((statement) =>
      statement.startsWith('CREATE TABLE IF NOT EXISTS document_asset_refs'),
    );

    expect(refs).toContain(`scope TEXT NOT NULL CHECK (scope IN ('stage', 'scene'))`);
    expect(refs).toContain('PRIMARY KEY (stage_id, scope, scene_id, asset_id)');
  });

  it('indexes the legacy-entry gate the collector asks on every pass', () => {
    // Without this the steady-state pass sequentially scans every entry,
    // forever, to answer a question whose answer is almost always "none".
    expect(ASSET_PG_SCHEMA).toContain(
      `CREATE INDEX IF NOT EXISTS asset_entries_legacy_idx
     ON asset_entries (id) WHERE committed_at IS NULL AND expires_at IS NULL`,
    );
  });

  it('creates every table before the statements that reference it', () => {
    // The array is in dependency order, and document_asset_refs' foreign key
    // is the one dependency a reordering could break silently: PostgreSQL
    // would refuse the CREATE TABLE, but only against a database that had not
    // already been provisioned by an earlier release.
    const entries = ASSET_PG_SCHEMA.findIndex((statement) =>
      statement.startsWith('CREATE TABLE IF NOT EXISTS asset_entries'),
    );
    const blobs = ASSET_PG_SCHEMA.findIndex((statement) =>
      statement.startsWith('CREATE TABLE IF NOT EXISTS asset_blobs'),
    );
    const refs = ASSET_PG_SCHEMA.findIndex((statement) =>
      statement.startsWith('CREATE TABLE IF NOT EXISTS document_asset_refs'),
    );

    expect(blobs).toBeGreaterThanOrEqual(0);
    expect(entries).toBeGreaterThan(blobs);
    expect(refs).toBeGreaterThan(entries);
  });
});

const schemas = [
  {
    name: 'DOCUMENT_PG_SCHEMA',
    actual: DOCUMENT_PG_SCHEMA,
    expected: EXPECTED_DOCUMENT_PG_SCHEMA,
    ensure: ensureDocumentSchema,
  },
  {
    name: 'RUNTIME_PG_SCHEMA',
    actual: RUNTIME_PG_SCHEMA,
    expected: EXPECTED_RUNTIME_PG_SCHEMA,
    ensure: ensureSchema,
  },
  {
    name: 'AGENT_SESSION_PG_SCHEMA',
    actual: AGENT_SESSION_PG_SCHEMA,
    expected: EXPECTED_AGENT_SESSION_PG_SCHEMA,
    ensure: ensureAgentSessionSchema,
  },
  {
    name: 'USER_SKILL_PG_SCHEMA',
    actual: USER_SKILL_PG_SCHEMA,
    expected: EXPECTED_USER_SKILL_PG_SCHEMA,
    ensure: ensureUserSkillSchema,
  },
  {
    name: 'AGENT_SESSION_MATERIAL_PG_SCHEMA',
    actual: AGENT_SESSION_MATERIAL_PG_SCHEMA,
    expected: EXPECTED_AGENT_SESSION_MATERIAL_PG_SCHEMA,
    ensure: ensureAgentSessionMaterialSchema,
  },
];

describe.each(schemas)('$name is a pinned contract', ({ name, actual, expected, ensure }) => {
  it('is exactly what the ensure function provisions', async () => {
    // Pinning the constant alone would not notice the ensure function growing
    // extra DDL, dropping the index statements, or reordering them. What a
    // consumer has to reproduce is what actually runs, so assert that.
    const { statements, queryable } = recordingQueryable();
    await ensure(queryable);

    expect(schemaStatements(statements)).toEqual(statementsOf(expected));
  });

  it('reissues the same statements where no version is recorded', async () => {
    const { statements, queryable } = recordingQueryable();
    await ensure(queryable);
    await ensure(queryable);

    const once = statementsOf(expected);
    expect(schemaStatements(statements)).toEqual([...once, ...once]);
  });

  it('matches the published DDL verbatim', () => {
    // A failure here is not a broken test: it means the schema changed. Update
    // this pin in the same change, and treat it as a breaking change for any
    // deployment that provisions these tables through its own migrations.
    expect(actual).toBe(expected);
  });

  it('keeps every statement guarded so the ensure functions stay idempotent', () => {
    const statements = splitSqlStatements(actual);

    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      // The splitter keeps leading `--` comment lines attached to the
      // statement that follows them; strip them before judging the DDL.
      const sql = statement
        .trim()
        .replace(/^(--[^\n]*\n?)+/, '')
        .trim();
      const localConstraintMigration =
        /^DO \$agent_session_[a-z_]+_constraint\$/.test(sql) &&
        /LOCK TABLE [a-z0-9_]+ IN ACCESS EXCLUSIVE MODE/.test(sql) &&
        /IF NOT EXISTS/.test(sql);
      const constraintValidation =
        /^DO \$agent_session_[a-z_]+_validation\$/.test(sql) &&
        /AND NOT convalidated/.test(sql) &&
        /VALIDATE CONSTRAINT [a-z0-9_]+/.test(sql);
      // The retired document owner column: each ALTER is guarded by a catalog
      // check that it has something to change, so a replay changes nothing.
      const retiredColumnRelaxation =
        /^DO \$document_stages_owner_retirement\$/.test(sql) &&
        (sql.match(/ALTER TABLE/g) ?? []).length ===
          (sql.match(/IF EXISTS \(\s*SELECT 1\s+FROM pg_attribute/g) ?? []).length &&
        !/DROP COLUMN/.test(sql);
      // The open-question backfill only fills rows still NULL, from the same
      // event-log rule the append path maintains, so a replay changes nothing.
      const openQuestionBackfill =
        /^UPDATE agent_sessions s\s+SET open_question_seq = pending\.seq\s/.test(sql) &&
        /AND s\.open_question_seq IS NULL$/.test(sql);
      // Likewise the activity backfill, and the default and NOT NULL it allows,
      // which PostgreSQL accepts again unchanged.
      const activityBackfill =
        sql === 'UPDATE agent_sessions SET activity_at = updated_at WHERE activity_at IS NULL' ||
        /^ALTER TABLE agent_sessions\s+ALTER COLUMN activity_at SET DEFAULT now\(\),\s+ALTER COLUMN activity_at SET NOT NULL$/.test(
          sql,
        );
      expect(
        /^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /.test(sql) ||
          openQuestionBackfill ||
          activityBackfill ||
          /^ALTER TABLE [a-z_]+\s+ADD COLUMN IF NOT EXISTS /.test(sql) ||
          localConstraintMigration ||
          constraintValidation ||
          retiredColumnRelaxation ||
          /^DROP INDEX IF EXISTS [a-z0-9_]+$/.test(sql) ||
          /^CREATE OR REPLACE FUNCTION /.test(sql) ||
          /^DROP TRIGGER IF EXISTS /.test(sql) ||
          // CREATE TRIGGER is made idempotent by the paired DROP TRIGGER IF
          // EXISTS that precedes it in the same schema constant.
          /^CREATE TRIGGER /.test(sql),
        `${name} statement is not an idempotent create or additive migration: ${statement}`,
      ).toBe(true);
    }
  });
});
