/**
 * Every schema store this application provisions, in its bootstrap order: the
 * storage package's PostgreSQL backends and this application's own tables.
 *
 * Several are provisioned lazily, by the feature that uses them (the agent
 * runtime's sessions, session materials and user skills, generation runs,
 * render jobs), so no single
 * bootstrap call covers them all. This list is what the startup check verifies
 * against the database (./schema-boot-check.ts), and what the upgrade and
 * checksum tests enumerate; a new store belongs here.
 */
import { AGENT_SESSION_PG_MIGRATIONS } from '@openmaic/storage/agent-session/pg';
import { ASSET_PG_MIGRATIONS } from '@openmaic/storage/asset/pg';
import { DOCUMENT_PG_MIGRATIONS } from '@openmaic/storage/document/pg';
import { AGENT_SESSION_MATERIAL_PG_MIGRATIONS } from '@openmaic/storage/material/pg';
import type { SchemaMigrationSet } from '@openmaic/storage/pg-migrations';
import { RUNTIME_PG_MIGRATIONS } from '@openmaic/storage/runtime/pg';
import { USER_SKILL_PG_MIGRATIONS } from '@openmaic/storage/skill/pg';

import { OWNER_AGENT_MIGRATIONS } from '@/lib/server/agents/store';

import { CHATGPT_PLAN_MIGRATIONS } from './chatgpt-plan';
import { COURSE_HOST_ATTRIBUTE_MIGRATIONS } from './course-host-attributes';
import { GENERATION_RUN_MIGRATIONS } from './generation-runs';
import { LEGACY_CLASSROOM_IMPORT_MIGRATIONS } from './legacy-classroom-imports';
import { LEGACY_IMPORT_BINDING_MIGRATIONS } from './legacy-import-bindings';
import { OWNER_MATERIAL_MIGRATIONS } from './owner-materials';
import { OWNER_MERGE_MIGRATIONS } from './owner-merges';
import { OWNER_PROFILE_MIGRATIONS } from './owner-profiles';
import { RESOURCE_REVISION_MIGRATIONS } from './resource-revisions';
import { RUNTIME_COMMAND_MIGRATIONS } from './runtime-commands';
import { SANDBOX_ENVIRONMENT_MIGRATIONS } from './sandbox-environments';
import { PBL_PROJECT_MIGRATIONS } from './pbl-projects';
import { PBL_MIGRATIONS } from './pbl-studies';
import { PLAN_ACCOUNT_SIGN_IN_MIGRATIONS } from './plan-account-sign-ins';
import { RENDER_JOB_MIGRATIONS } from './render-jobs';
import { SESSION_MATERIAL_LINK_MIGRATIONS } from './session-material-links';
import { SESSION_TURN_ATTRIBUTE_MIGRATIONS } from './session-turn-attributes';
import { STAGE_META_MIGRATIONS } from './stage-meta';
import { WORKSPACE_MODEL_CONFIG_MIGRATIONS } from './workspace-model-config';

export const APP_SCHEMA_STORES: readonly SchemaMigrationSet[] = [
  RUNTIME_PG_MIGRATIONS,
  DOCUMENT_PG_MIGRATIONS,
  STAGE_META_MIGRATIONS,
  OWNER_MERGE_MIGRATIONS,
  LEGACY_IMPORT_BINDING_MIGRATIONS,
  COURSE_HOST_ATTRIBUTE_MIGRATIONS,
  RESOURCE_REVISION_MIGRATIONS,
  OWNER_MATERIAL_MIGRATIONS,
  ASSET_PG_MIGRATIONS,
  LEGACY_CLASSROOM_IMPORT_MIGRATIONS,
  WORKSPACE_MODEL_CONFIG_MIGRATIONS,
  OWNER_AGENT_MIGRATIONS,
  RUNTIME_COMMAND_MIGRATIONS,
  PLAN_ACCOUNT_SIGN_IN_MIGRATIONS,
  OWNER_PROFILE_MIGRATIONS,
  AGENT_SESSION_PG_MIGRATIONS,
  AGENT_SESSION_MATERIAL_PG_MIGRATIONS,
  SESSION_MATERIAL_LINK_MIGRATIONS,
  SESSION_TURN_ATTRIBUTE_MIGRATIONS,
  USER_SKILL_PG_MIGRATIONS,
  GENERATION_RUN_MIGRATIONS,
  SANDBOX_ENVIRONMENT_MIGRATIONS,
  PBL_PROJECT_MIGRATIONS,
  PBL_MIGRATIONS,
  RENDER_JOB_MIGRATIONS,
  CHATGPT_PLAN_MIGRATIONS,
];
