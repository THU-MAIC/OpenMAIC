/**
 * The `agent-loop` mode of `/api/generate-classroom` (mode `'agent-loop'` in
 * the request body). A request is a single-course operation: the API layer
 * binds the course to the owner with an `executionPolicy`, the workbench
 * runner creates the pages with the course tools, the API validates and
 * commits the pages, and an invalid course is fed back to the agent within the
 * operation's time budget. The host keeps the authorization callbacks
 * (`configureCourseTaskHost` in `course-task-policy.ts`): a single-course
 * grant (`selectPolicy`), execution/script/media authorization, and may revoke
 * them at any time.
 *
 * The job id is the caller's `operationId`. Submitting the same operation
 * again after a lost reply replays the accepted command.
 */
import { randomUUID } from 'node:crypto';
import {
  AGENT_SESSION_CLAIM_PROTOCOL,
  AGENT_SESSION_SCHEMA_CHECK_CACHE_MS,
  DocumentNotFoundError,
  type AgentSessionMeta,
} from '@openmaic/storage';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { isStageIdTakenError } from '@/lib/persistence/owner-bound-document-store';
import {
  acceptCommandIn,
  CommandKeyReusedError,
  findAcceptedCommand,
} from '@/lib/persistence/runtime-commands';
import { putSessionTurnAttributes } from '@/lib/persistence/session-turn-attributes';
import { withOwnerDocuments } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { getSessionMaterialQueryable } from '@/lib/server/agent-runtime/session-materials';
import { agentSessionStoreIn, getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';
import { withTurnAdmitted } from '@/lib/server/sessions/commands';
import { selectCoursePolicy } from '@/lib/server/sessions/course-task-policy';
import {
  CourseTaskError,
  type CourseTask,
  type CourseTaskReceipt,
  type Operation,
} from '@/lib/server/sessions/course-task-types';
import { agentRuntimeConfig } from './agent-runtime/config';
import { CLASSROOM_JOB_POLL_INTERVAL_MS } from './generate-classroom-job';
import type { ErrorCode } from '@/runtime/contract/schema/error-codes';

export { configureCourseTaskHost } from '@/lib/server/sessions/course-task-policy';
export * from '@/lib/server/sessions/course-task-types';

/** Wall-clock budget when the request names none. */
export const AGENT_LOOP_DEFAULT_BUDGET_MS = 30 * 60_000;
/** A request must leave the run enough time to create and validate a course. */
export const AGENT_LOOP_MIN_BUDGET_MS = 60_000;
/** Nobody is expected to wait longer than this for a single course. */
export const AGENT_LOOP_MAX_BUDGET_MS = 2 * 60 * 60_000;

const OPERATION_ID = /^(?!run-[A-Za-z0-9_-]{16}$)[a-zA-Z0-9_-]{1,128}$/;
const STAGE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_REQUIREMENT_LENGTH = 32_000;

export interface AgentLoopRequest {
  readonly requirement: string;
  readonly operationId: string;
  readonly stageId?: string;
  readonly timeBudgetMs?: number;
}

export type ParsedAgentLoopBody =
  | { ok: true; input: AgentLoopRequest }
  | { ok: false; code: 'INVALID_REQUEST' | 'MISSING_REQUIRED_FIELD'; message: string };

const AGENT_LOOP_FIELDS = new Set([
  'mode',
  'requirement',
  'operationId',
  'stageId',
  'timeBudgetMs',
]);

/**
 * The agent-loop request body is
 * `{ mode: 'agent-loop', requirement, operationId, stageId?, timeBudgetMs? }`.
 * Unknown fields are refused so a misspelled field cannot silently drop a
 * constraint.
 */
export function parseAgentLoopBody(raw: unknown): ParsedAgentLoopBody {
  const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (body.materialIds !== undefined) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: 'materialIds is not supported in agent-loop mode',
    };
  }
  for (const key of Object.keys(body)) {
    if (!AGENT_LOOP_FIELDS.has(key)) {
      return { ok: false, code: 'INVALID_REQUEST', message: `Unsupported field: ${key}` };
    }
  }
  if (typeof body.requirement !== 'string' || !body.requirement.trim()) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      message: 'Missing required field: requirement',
    };
  }
  if (body.requirement.length > MAX_REQUIREMENT_LENGTH || body.requirement.includes('\0')) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Invalid field: requirement' };
  }
  if (typeof body.operationId !== 'string' || !body.operationId) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      message: 'Missing required field: operationId',
    };
  }
  if (!OPERATION_ID.test(body.operationId)) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: 'Invalid field: operationId (1-128 letters, digits, "_" or "-")',
    };
  }
  if (
    body.stageId !== undefined &&
    (typeof body.stageId !== 'string' ||
      !STAGE_ID.test(body.stageId) ||
      /\bast_[a-z0-9]+/i.test(body.stageId))
  ) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Invalid field: stageId' };
  }
  if (body.timeBudgetMs !== undefined) {
    if (
      typeof body.timeBudgetMs !== 'number' ||
      !Number.isSafeInteger(body.timeBudgetMs) ||
      body.timeBudgetMs < AGENT_LOOP_MIN_BUDGET_MS ||
      body.timeBudgetMs > AGENT_LOOP_MAX_BUDGET_MS
    ) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: `timeBudgetMs must be an integer between ${AGENT_LOOP_MIN_BUDGET_MS} and ${AGENT_LOOP_MAX_BUDGET_MS}`,
      };
    }
  }
  return {
    ok: true,
    input: {
      requirement: body.requirement,
      operationId: body.operationId,
      ...(body.stageId !== undefined ? { stageId: body.stageId as string } : {}),
      ...(body.timeBudgetMs !== undefined ? { timeBudgetMs: body.timeBudgetMs as number } : {}),
    },
  };
}

function validate(principal: OwnerPrincipal, input: CourseTask): CourseTask {
  if (
    !principal.ownerId ||
    principal.assurance !== 'verified' ||
    principal.kind === 'anonymous' ||
    principalFromStoredOwner(principal.ownerId).kind === 'anonymous' ||
    principal.pendingClaim ||
    principal.ownerId !== input?.ownerId
  )
    throw new CourseTaskError('TASK_FORBIDDEN');
  const { operationId, mode, text, stageId, timeBudgetMs } = input;
  if (
    Object.keys(input).some(
      (k) => !['ownerId', 'operationId', 'mode', 'text', 'stageId', 'timeBudgetMs'].includes(k),
    ) ||
    typeof operationId !== 'string' ||
    !OPERATION_ID.test(operationId) ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > MAX_REQUIREMENT_LENGTH ||
    text.includes('\0') ||
    mode !== 'create' ||
    (stageId !== undefined &&
      (typeof stageId !== 'string' ||
        !STAGE_ID.test(stageId) ||
        /\bast_[a-z0-9]+/i.test(stageId))) ||
    (timeBudgetMs !== undefined &&
      (typeof timeBudgetMs !== 'number' ||
        !Number.isSafeInteger(timeBudgetMs) ||
        timeBudgetMs < AGENT_LOOP_MIN_BUDGET_MS ||
        timeBudgetMs > AGENT_LOOP_MAX_BUDGET_MS))
  )
    throw new CourseTaskError('TASK_INVALID');
  return Object.freeze({ ...input });
}

/** A new operation is always a fresh, single-message session. */
export async function submitAgentLoopJob(
  principal: OwnerPrincipal,
  input: CourseTask,
  headers: Headers = new Headers(),
): Promise<CourseTaskReceipt> {
  const task = validate(principal, input);
  const { ownerId, operationId, mode, text } = task;
  const command = {
    type: 'course-task',
    action: mode,
    key: operationId,
    request: task,
  };
  const db = await getSessionMaterialQueryable();
  try {
    const previous = await findAcceptedCommand(db, ownerId, command);
    if (!previous) {
      if (!isAgentRuntimeConfigured()) throw new CourseTaskError('TASK_DISABLED');
      // A worker behind this protocol may still claim using a cached schema
      // compatibility check after its heartbeat stops, so keep admission closed
      // until that cache is certainly expired as well as the lease TTL.
      const staleBefore =
        Date.now() -
        Math.max(
          agentRuntimeConfig.leaseTtlMs,
          AGENT_SESSION_SCHEMA_CHECK_CACHE_MS + agentRuntimeConfig.heartbeatIntervalMs,
        );
      const behind = await (
        await getAgentSessionStore()
      ).countWorkersBehindProtocol(staleBefore, AGENT_SESSION_CLAIM_PROTOCOL);
      if (behind > 0) throw new CourseTaskError('TASK_WORKERS_UPGRADING');
      const grant = await selectCoursePolicy(principal, task);
      await assertWorkspaceModelsAuthorized(ownerId, ['agent']);
      const executionPolicy = {
        ...grant,
        deadlineAt: Date.now() + (task.timeBudgetMs ?? AGENT_LOOP_DEFAULT_BUDGET_MS),
      };
      const stageId = task.stageId ?? 'stage-' + randomUUID();
      await withTurnAdmitted(
        principal,
        { action: 'create', courseId: stageId, operationId, headers },
        (admission) =>
          withOwnerDocuments(principal, (documents, tx) =>
            acceptCommandIn(tx, command, async () => {
              const admitted = admission();
              const now = Date.now();
              await documents.createDocument({
                stage: { id: stageId, name: 'Untitled', createdAt: now, updatedAt: now },
                scenes: [],
                outline: {
                  producer: 'server-job',
                  outlines: [],
                  requirement: '',
                  generationComplete: false,
                  createdAt: now,
                  updatedAt: now,
                },
              });
              const store = agentSessionStoreIn(tx.db);
              const { id } = await store.createSession({
                ownerId,
                prompt: text,
                stageId,
                executionPolicy,
              });
              const { seq } = await store.postUserMessage(id, { text });
              if (admitted) await putSessionTurnAttributes(tx.db, id, seq, admitted.attributes);
              return { id, seq };
            }),
          ),
      );
    }
  } catch (error) {
    if (error instanceof CommandKeyReusedError || isStageIdTakenError(error))
      throw new CourseTaskError('TASK_CONFLICT');
    if (error instanceof DocumentNotFoundError) throw new CourseTaskError('TASK_FORBIDDEN');
    throw error;
  }
  const receipt = await readAgentLoopJob(task);
  if (!receipt) throw new CourseTaskError('TASK_RECEIPT_UNAVAILABLE');
  return receipt;
}

async function lookup({ ownerId, operationId }: Operation) {
  return (await getAgentSessionStore()).getSessionByOperation(ownerId, operationId);
}

function deadlineOf(meta: AgentSessionMeta): number | undefined {
  const deadline = meta.executionPolicy?.deadlineAt;
  return typeof deadline === 'number' && Number.isFinite(deadline) ? deadline : undefined;
}

function failureCode(meta: AgentSessionMeta): string {
  if (meta.status === 'cancelled') return 'TASK_CANCELLED';
  if (meta.error && /^[A-Z][A-Z_]{1,63}$/.test(meta.error)) return meta.error;
  return 'COURSE_TASK_FAILED';
}

/** Reconcile a lost reply without admitting another turn or running a model. */
export async function readAgentLoopJob(operation: Operation): Promise<CourseTaskReceipt | null> {
  const meta = await lookup(operation);
  if (!meta) return null;
  const { ownerId, id: sessionId, stageId, status } = meta;
  const receipt = { ownerId, operationId: operation.operationId, sessionId, stageId };
  // A queued operation nobody claimed past its deadline can never run: the
  // worker's first check refuses it. A running one is left to the worker,
  // whose next boundary check settles it as timed out; answering failure here
  // would let a settled save in the same instant flip the terminal answer.
  if (status === 'queued') {
    const deadline = deadlineOf(meta);
    if (deadline !== undefined && Date.now() >= deadline)
      return { ...receipt, state: 'failed', errorCode: 'COURSE_TASK_TIMEOUT' };
    return { ...receipt, state: status };
  }
  if (status === 'running') return { ...receipt, state: status };
  if (status === 'succeeded') {
    // Never promote a successful conversation turn lacking the explicit course receipt.
    const db = await getSessionMaterialQueryable();
    const { rows } = await db.query<{ total: unknown; summary: CourseTaskReceipt['summary'] }>(
      `SELECT data->'course'->'total' AS total, data->'course'->'summary' AS summary FROM agent_session_events
       WHERE session_id = $1 AND type = 'session_end' ORDER BY seq DESC LIMIT 1`,
      [sessionId],
    );
    const total = rows[0]?.total;
    if (typeof total === 'number' && Number.isSafeInteger(total) && total > 0)
      return {
        ...receipt,
        state: 'completed',
        total,
        summary: rows[0]?.summary,
      };
    return { ...receipt, state: 'failed', errorCode: 'COURSE_TASK_INCOMPLETE' };
  }
  return { ...receipt, state: 'failed', errorCode: failureCode(meta) };
}

const FAILURE_MESSAGES: Record<string, string> = {
  COURSE_TASK_TIMEOUT: 'Course creation exceeded its time budget',
  COURSE_TASK_INCOMPLETE: 'The course did not pass validation',
  TASK_CANCELLED: 'Course creation was cancelled',
  TASK_FORBIDDEN: 'Course creation authorization was revoked',
  TASK_AUTHORIZATION_UNAVAILABLE: 'Course creation authorization could not be checked',
};

/** The job an agent-loop poll answers with. */
export function agentLoopJobView(receipt: CourseTaskReceipt, origin: string) {
  const status =
    receipt.state === 'completed'
      ? 'succeeded'
      : receipt.state === 'failed'
        ? 'failed'
        : receipt.state;
  const message =
    status === 'queued'
      ? 'Course creation job queued'
      : status === 'running'
        ? 'Creating the course'
        : status === 'succeeded'
          ? 'Course creation completed'
          : (FAILURE_MESSAGES[receipt.errorCode ?? ''] ?? 'Course creation failed');
  return {
    jobId: receipt.operationId,
    mode: 'agent-loop',
    sessionId: receipt.sessionId,
    courseId: receipt.stageId,
    status,
    step: status,
    progress: status === 'succeeded' ? 100 : status === 'running' ? 50 : 0,
    message,
    pollUrl: `${origin}/api/generate-classroom/${receipt.operationId}`,
    pollIntervalMs: CLASSROOM_JOB_POLL_INTERVAL_MS,
    ...(status === 'succeeded'
      ? {
          result: {
            classroomId: receipt.stageId,
            url: `${origin}/classroom/${receipt.stageId}`,
            scenesCount: receipt.total ?? 0,
            ...(receipt.summary ? { summary: receipt.summary } : {}),
          },
        }
      : {}),
    ...(status === 'failed'
      ? { error: message, errorCode: receipt.errorCode ?? 'COURSE_TASK_FAILED' }
      : {}),
    retryable: false,
    done: status === 'succeeded' || status === 'failed',
  };
}

const REFUSAL: Record<string, { status: number; code: ErrorCode; message: string }> = {
  TASK_FORBIDDEN: {
    status: 403,
    code: 'FORBIDDEN',
    message: 'This owner may not create a course this way',
  },
  TASK_INVALID: { status: 400, code: 'INVALID_REQUEST', message: 'Invalid course request' },
  TASK_CONFLICT: {
    status: 409,
    code: 'CONFLICT',
    message: 'The operation or course already exists',
  },
  TASK_DISABLED: {
    status: 503,
    code: 'RUNTIME_UNAVAILABLE',
    message: 'Agent-loop course creation is not enabled',
  },
  TASK_RECEIPT_UNAVAILABLE: {
    status: 503,
    code: 'RUNTIME_UNAVAILABLE',
    message: 'The course operation is not readable yet',
  },
  TASK_AUTHORIZATION_UNAVAILABLE: {
    status: 503,
    code: 'RUNTIME_UNAVAILABLE',
    message: 'Course authorization could not be checked',
  },
  TASK_WORKERS_UPGRADING: {
    status: 503,
    code: 'RUNTIME_UNAVAILABLE',
    message: 'Course creation is waiting for agent workers to finish upgrading',
  },
};

/** The HTTP refusal for a `CourseTaskError`, or null for any other failure. */
export function agentLoopRefusal(
  error: unknown,
): { status: number; code: ErrorCode; message: string } | null {
  return error instanceof CourseTaskError ? (REFUSAL[error.code] ?? null) : null;
}
