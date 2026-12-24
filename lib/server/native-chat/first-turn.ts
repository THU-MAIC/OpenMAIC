import type { Admission } from './admission';
import { randomUUID } from 'node:crypto';
import { NATIVE_CHAT_PREFIX, NATIVE_CHAT_KIND } from '@/lib/persistence/native-chat-log';
import {
  acceptChatCommand,
  clock,
  initialState,
  transactionStore,
  bounded,
  lockCourse,
  type Provider,
} from './turn-log';
import { outputWriter } from './turn-writer';

interface FirstTurn {
  stageId: string;
  learnerKey: string;
  commandId: string;
  question: string;
  controllerId?: string;
}

/** Internal, already authorized course scope. A new key starts a new conversation.
 * The server assigns its public id. Only the winning commit receives a writer. */
export async function acceptFirstTurn(
  provider: Provider,
  input: FirstTurn,
  leaseMs = 30000,
  admission?: Admission,
) {
  const selected = admission ? { selection: admission.selection } : {};
  const { stageId, learnerKey, commandId, question } = input;
  const command = { stageId, learnerKey, commandId, question };
  const controllerId = input.controllerId ?? commandId;
  // A course discussion opens without a learner message. Never invent one.
  const discussion = admission?.selection?.discussionActionId !== undefined;
  if (
    ![commandId, controllerId].every((id) => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)) ||
    (discussion ? question !== '' : !question.trim()) ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1 ||
    leaseMs > 2147483647
  ) {
    throw new Error('Invalid Native first turn');
  }

  const executionId = randomUUID();
  const receipt = await acceptChatCommand(
    provider,
    command,
    { action: 'start', key: commandId, request: { courseId: stageId, question, ...selected } },
    async (tx) => {
      await lockCourse(tx, command);
      await admission?.start(tx, executionId, admission.selection);
      await provider.reserveGeneration?.(tx, executionId);
      const id = randomUUID();
      const sessionId = NATIVE_CHAT_PREFIX + id;
      const createdAt = new Date().toISOString();
      const record = bounded({
        sessionId,
        id: executionId,
        createdAt,
        payload: {
          version: 1,
          type: 'accepted',
          ...selected,
          instanceId: id,
          commandId,
          question,
          executionId,
          controlSeq: 0,
          state: initialState(
            { stageId, learnerKey, instanceId: id },
            controllerId,
            executionId,
            0,
            leaseMs,
            await clock(tx),
          ),
        },
      });
      const store = transactionStore(tx);
      await store.createSession({
        id: sessionId,
        stageId,
        learnerKey,
        kind: NATIVE_CHAT_KIND,
        status: 'active',
        createdAt,
        updatedAt: createdAt,
      });
      const first = await store.appendRecord(record, { expectedLastSeq: null });
      return { id, seq: first.seq };
    },
    admission?.principal,
  );
  if (receipt.duplicate) return { ...receipt, duplicate: true as const };
  return {
    ...receipt,
    duplicate: false as const,
    ...outputWriter(
      provider,
      { stageId, learnerKey, instanceId: receipt.id },
      receipt.seq - 1,
      executionId,
      leaseMs,
    ),
  };
}
