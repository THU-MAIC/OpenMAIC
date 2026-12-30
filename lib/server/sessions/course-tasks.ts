/** Server-only entry points. The host authenticates both submissions and receipt lookups. */
import { randomUUID } from 'node:crypto';
import { DocumentNotFoundError, type AgentSessionMeta } from '@openmaic/storage';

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
import { withTurnAdmitted } from './commands';
import { selectCoursePolicy } from './course-task-policy';
import {
  CourseTaskError,
  type CourseTask,
  type CourseTaskReceipt,
  type Operation,
} from './course-task-types';

export { configureCourseTaskHost } from './course-task-policy';
export * from './course-task-types';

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
  const { operationId, mode, text, stageId } = input;
  if (
    Object.keys(input).some(
      (k) => !['ownerId', 'operationId', 'mode', 'text', 'stageId'].includes(k),
    ) ||
    typeof operationId !== 'string' ||
    !/^[a-zA-Z0-9._:-]{1,256}$/.test(operationId) ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 32_000 ||
    text.includes('\0') ||
    mode !== 'create' ||
    (stageId !== undefined &&
      (typeof stageId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(stageId) ||
        /ast_[a-z0-9]+/i.test(stageId)))
  )
    throw new CourseTaskError('TASK_INVALID');
  return Object.freeze({ ...input });
}

/** A new operation is always a fresh, single-message session. */
export async function submitCourseTask(
  principal: OwnerPrincipal,
  input: CourseTask,
  headers = new Headers(),
): Promise<CourseTaskReceipt> {
  const task = validate(principal, input);
  const executionPolicy = await selectCoursePolicy(principal, task);
  const { ownerId, operationId, mode, text } = task;
  const command = {
    type: 'course-task',
    action: mode,
    key: operationId,
    // A retry may receive a fresh grant. Only the original binding can execute.
    request: task,
  };
  const db = await getSessionMaterialQueryable();
  try {
    const previous = await findAcceptedCommand(db, ownerId, command);
    if (!previous) {
      if (!isAgentRuntimeConfigured()) throw new CourseTaskError('TASK_DISABLED');
      await assertWorkspaceModelsAuthorized(null, ['agent']);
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
  const receipt = await readCourseTask(task);
  if (!receipt) throw new CourseTaskError('TASK_RECEIPT_UNAVAILABLE');
  return receipt;
}

async function lookup({ ownerId, operationId }: Operation) {
  return (await getAgentSessionStore()).getSessionByOperation(ownerId, operationId);
}

function failureCode(meta: AgentSessionMeta) {
  if (meta.status === 'cancelled') return 'TASK_CANCELLED';
  return meta.error && /^[A-Z][A-Z_]{1,63}$/.test(meta.error) ? meta.error : 'COURSE_TASK_FAILED';
}

/** Reconcile a lost reply without admitting another turn or running a model. */
export async function readCourseTask(operation: Operation): Promise<CourseTaskReceipt | null> {
  const meta = await lookup(operation);
  if (!meta) return null;
  const { ownerId, id: sessionId, stageId, status } = meta;
  const receipt = { ownerId, operationId: operation.operationId, sessionId, stageId };
  if (status === 'queued' || status === 'running') return { ...receipt, state: status };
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
        ...(rows[0]?.summary ? { summary: rows[0].summary } : {}),
      };
    return { ...receipt, state: 'failed', errorCode: 'COURSE_TASK_INCOMPLETE' };
  }
  return { ...receipt, state: 'failed', errorCode: failureCode(meta) };
}
