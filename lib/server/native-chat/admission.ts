import type { Queryable } from '@openmaic/storage/runtime/pg';
import { createLogger } from '@/lib/logger';
import { NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import { abortable } from '@/lib/server/agent-runtime/abortable';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { executionFailure } from './execution-failure';
import { acceptFirstTurn } from './first-turn';
import { controlTurn, type Command } from './turn-control';
import { lockedTurn, interrupt, TurnConflict, Unavailable, type Provider } from './turn-log';
import { prepareMaterial, selectionOf, type Selection } from './turn-material';

const log = createLogger('NativeChatAdmission');

export interface Admission {
  principal: OwnerPrincipal;
  selection?: Selection;
  start: (tx: Queryable, executionId: string, selection: unknown) => Promise<void>;
}

// Ask the same command path to decide whether work is needed. Only a new
// execution unwinds its provisional key and locks. The second pass repeats
// all checks, including deduplication, against the then-current state.
async function admit<T extends { id: string; duplicate: boolean }>(
  provider: Provider,
  principal: OwnerPrincipal,
  stageId: string,
  selection: Selection | undefined,
  preflight: (() => Promise<AbortSignal>) | undefined,
  submit: (admission: Admission) => Promise<T>,
) {
  const authorize = () => authorizeCourseRead(provider.pool, principal, stageId);
  await authorize();
  let prepared: Awaited<ReturnType<typeof prepareMaterial>> | undefined;
  let deadline: AbortSignal | undefined;
  let execution: string | undefined;
  const need = new Error('Native turn requires material');
  let wanted: Selection | undefined;
  const admission: Admission = {
    principal,
    selection,
    async start(tx, id, value) {
      if (!prepared) {
        wanted = selectionOf(value);
        throw need;
      }
      await prepared.verify(tx);
      deadline?.throwIfAborted();
      execution = id;
    },
  };
  let receipt: T;
  try {
    receipt = await submit(admission);
  } catch (error) {
    if (error !== need || !wanted) throw error;
    prepared = await prepareMaterial(provider, principal, stageId, wanted);
    deadline = await preflight?.();
    await authorize();
    receipt = await submit(admission);
  }
  const scope = { instanceId: receipt.id, stageId, learnerKey: principal.ownerId };
  // Only this execution may be interrupted. Return a decision so the
  // interruption commits before the caller sees a refusal.
  const canDeliver = (authorized: boolean) =>
    provider.withTransaction(async (tx) => {
      const turn = await lockedTurn(tx, scope);
      if (turn.state.executionId !== execution || turn.state.status !== 'running') return false;
      if (authorized && !turn.expired) return true;
      await interrupt(tx, turn);
      return false;
    });

  // Library lookups run outside the transaction. A failure here cannot
  // undo acceptance, and cleanup must not mask the original access error.
  // A new execution already holds a host slot. Its deadline also covers
  // this final access check, even if the library never settles.
  try {
    if (execution && deadline) await abortable(authorize(), deadline);
    else await authorize();
  } catch (error) {
    if (execution) {
      try {
        await canDeliver(false);
      } catch (cleanupError) {
        if (!(cleanupError instanceof Unavailable))
          log.warn(
            'Could not interrupt an undelivered turn. Lease recovery may be needed.',
            executionFailure(execution, cleanupError),
          );
      }
    }
    throw error;
  }
  if (!execution || receipt.duplicate || !prepared) return { ...receipt, material: undefined };
  // Committed, but this execution no longer owns the turn. Nothing rolled back.
  if (!(await canDeliver(true))) throw new TurnConflict();
  return { ...receipt, material: prepared.material };
}

export function startClassroomTurn(
  provider: Provider,
  principal: OwnerPrincipal,
  input: {
    stageId: string;
    commandId: string;
    controllerId: string;
    question: string;
    selection: Selection;
  },
  leaseMs?: number,
  preflight?: () => Promise<AbortSignal>,
) {
  const { selection, ...command } = input;
  if (!command.controllerId) throw new Unavailable();
  return admit(
    provider,
    principal,
    command.stageId,
    selectionOf(selection),
    preflight,
    (admission) =>
      acceptFirstTurn(provider, { ...command, learnerKey: principal.ownerId }, leaseMs, admission),
  );
}

export async function classroomScope(provider: Provider, learnerKey: string, instanceId: string) {
  const { rows } = await provider.pool.query<{ stage_id: string }>(
    "SELECT stage_id FROM runtime_sessions WHERE id=$1 AND learner_key=$2 AND kind=$3 AND status='active'",
    [NATIVE_CHAT_PREFIX + instanceId, learnerKey, NATIVE_CHAT_KIND],
  );
  const stageId = rows[0]?.stage_id;
  if (!stageId) throw new Unavailable();
  return { stageId, learnerKey, instanceId };
}

type Control =
  | Exclude<Command, { type: 'replace' }>
  | (Extract<Command, { type: 'replace' }> & { selection: Selection });

export async function controlClassroomTurn(
  provider: Provider,
  principal: OwnerPrincipal,
  instanceId: string,
  input: Control,
  preflight?: () => Promise<AbortSignal>,
) {
  const command = structuredClone(input);
  const learnerKey = principal.ownerId;
  const scope = await classroomScope(provider, learnerKey, instanceId);
  const { stageId } = scope;
  if (command.type === 'replace') {
    const { selection, ...intent } = command;
    const selected = selectionOf(selection);
    // A replacement asks a learner question. Only a first turn opens a discussion.
    if (selected.discussionActionId !== undefined) throw new Unavailable();
    return admit(provider, principal, stageId, selected, preflight, (a) =>
      controlTurn(provider, scope, intent, a),
    );
  }
  return admit(provider, principal, stageId, undefined, preflight, (a) =>
    controlTurn(provider, scope, command, a),
  );
}
