import type { ClaimedAgentSession } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { getSessionMaterialQueryable } from '@/lib/server/agent-runtime/session-materials';
import { assertServer } from '@/lib/server/host-hook-registration';
import { withinAdmissionTimeout } from '@/lib/server/host-hook-admission';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  COURSE_TASK_REFERENCES,
  CourseTaskError,
  type CourseTask,
  type CourseTaskBinding,
  type CourseTaskHost,
} from './course-task-types';

const key = Symbol.for('openmaic.course-task-host');
const registry = globalThis as typeof globalThis & { [key]?: CourseTaskHost };

/** Register before starting the Runtime to allow unattended creation alongside workbench sessions. */
export function configureCourseTaskHost(host: CourseTaskHost): void {
  assertServer('configureCourseTaskHost');
  if (registry[key]) throw new Error('Course task host already configured');
  registry[key] = Object.freeze({
    selectReferences: host.selectReferences?.bind(host),
    selectPolicy: host.selectPolicy.bind(host),
    authorizeExecution: host.authorizeExecution.bind(host),
    authorizeScriptedInteractive: host.authorizeScriptedInteractive?.bind(host),
    authorizeMedia: host.authorizeMedia?.bind(host),
  });
}

export function resetCourseTaskHostForTests(): void {
  delete registry[key];
}

export function courseTasksEnabled(): boolean {
  return !!registry[key];
}

export async function selectCoursePolicy(principal: OwnerPrincipal, task: CourseTask) {
  const host = registry[key];
  if (!host) throw new CourseTaskError('TASK_FORBIDDEN');
  const grant = await withinAdmissionTimeout(
    () => host.selectPolicy(principal, task),
    'selectPolicy',
  ).catch(() => {
    throw new CourseTaskError('TASK_AUTHORIZATION_UNAVAILABLE');
  });
  if (
    grant?.policy !== 'single-course-v1' ||
    typeof grant.authorizationRef !== 'string' ||
    !grant.authorizationRef.trim() ||
    grant.authorizationRef.length > 256 ||
    grant.authorizationRef.includes('\0')
  )
    throw new CourseTaskError('TASK_FORBIDDEN');
  return {
    policy: grant.policy,
    authorizationRef: grant.authorizationRef,
    operationId: task.operationId,
    mode: task.mode,
  };
}

function bindingFor(meta: ClaimedAgentSession): CourseTaskBinding {
  const grant = meta.executionPolicy;
  if (grant?.policy !== 'single-course-v1') throw new CourseTaskError('UNKNOWN_EXECUTION_POLICY');
  const { mode, authorizationRef, operationId, policy } = grant;
  if (meta.existingCourse || mode !== 'create' || !authorizationRef || !operationId)
    throw new CourseTaskError('TASK_FORBIDDEN');
  return {
    sessionId: meta.id,
    stageId: meta.stageId,
    ownerId: meta.ownerId,
    mode,
    authorizationRef,
    operationId,
    policy,
  };
}

export async function courseTaskReferenceSelection(meta: ClaimedAgentSession) {
  const select = registry[key]?.selectReferences;
  if (!select) return undefined;
  const binding = bindingFor(meta);
  const paths = await withinAdmissionTimeout(() => select(binding), 'selectReferences').catch(
    () => {
      throw new CourseTaskError('TASK_AUTHORIZATION_UNAVAILABLE');
    },
  );
  if (!Array.isArray(paths) || !paths.every((path) => COURSE_TASK_REFERENCES.includes(path)))
    throw new CourseTaskError('TASK_FORBIDDEN');
  return paths;
}

export async function courseTaskScriptedAllowed(meta: ClaimedAgentSession) {
  const authorize = registry[key]?.authorizeScriptedInteractive;
  if (!authorize) return false;
  const binding = bindingFor(meta);
  return (
    (await withinAdmissionTimeout(() => authorize(binding), 'authorizeScriptedInteractive').catch(
      () => {
        throw new CourseTaskError('TASK_AUTHORIZATION_UNAVAILABLE');
      },
    )) === true
  );
}

export async function courseTaskMediaAllowed(meta: ClaimedAgentSession, kind: 'image' | 'tts') {
  const authorize = registry[key]?.authorizeMedia;
  if (!authorize) return false;
  const binding = bindingFor(meta);
  return (
    (await withinAdmissionTimeout(() => authorize(binding, kind), 'authorizeMedia').catch(() => {
      throw new CourseTaskError('TASK_AUTHORIZATION_UNAVAILABLE');
    })) === true
  );
}

/** A lease alone grants no access. The host can revoke the binding between tool calls. */
export async function assertCourseTaskAuthorized(
  meta: ClaimedAgentSession,
  transaction?: Queryable,
): Promise<void> {
  const binding = bindingFor(meta);
  const { sessionId, ownerId, stageId } = binding;
  const { attempt, lease } = meta;
  const host = registry[key];
  if (
    !host ||
    !lease ||
    (await withinAdmissionTimeout(
      () => host.authorizeExecution(binding),
      'authorizeExecution',
    ).catch(() => {
      throw new CourseTaskError('TASK_AUTHORIZATION_UNAVAILABLE');
    })) !== true
  )
    throw new CourseTaskError('TASK_FORBIDDEN');

  const db = transaction ?? (await getSessionMaterialQueryable());
  const { rows } = await db.query(
    `SELECT 1 FROM agent_sessions s JOIN stage_meta m
       ON m.stage_id = s.stage_id AND m.owner_id = s.owner_id AND m.deleted_at IS NULL
     WHERE s.id = $1 AND s.owner_id = $2 AND s.stage_id = $3 AND s.status = 'running'
       AND s.lease_worker_id = $4 AND s.attempt = $5 AND s.execution_policy = $6::jsonb
       AND s.deleted_at IS NULL AND s.cancel_requested_at IS NULL
       AND s.lease_heartbeat_at >= $7`,
    [
      sessionId,
      ownerId,
      stageId,
      lease.workerId,
      attempt,
      JSON.stringify(meta.executionPolicy),
      Date.now() - agentRuntimeConfig.leaseTtlMs,
    ],
  );
  if (!rows.length) throw new CourseTaskError('TASK_FORBIDDEN');
}
