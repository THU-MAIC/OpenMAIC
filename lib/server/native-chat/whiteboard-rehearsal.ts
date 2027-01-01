import { randomUUID } from 'node:crypto';
import { RuntimeAppendConflictError } from '@openmaic/storage';

import { RehearsalTooLarge } from '@/lib/chat/pi/tools/native-whiteboard';
import { applyWhiteboardRuntimeOperation } from '@/lib/whiteboard/runtime/fold';
import type { WhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import {
  WhiteboardRuntimeNoChangeError,
  type FoldedWhiteboardRuntimeState,
  type Sha256Digest,
  type WhiteboardRuntimePayloadV1,
} from '@/lib/whiteboard/runtime/types';
import {
  assertWhiteboardRuntimePayload,
  cloneCanonicalJson,
  sha256Canonical,
} from '@/lib/whiteboard/runtime/validate';

export interface WhiteboardRehearsalOptions {
  stageId: string;
  /**
   * The actual whiteboard session, or the predicted one when the board does not exist yet. Used
   * only to derive the board ID of a first stroke; never exposed through `read`.
   */
  sessionId: string;
  /** The shared board state this execution starts from. */
  base: FoldedWhiteboardRuntimeState;
  /**
   * Durably records one accepted edit. The rehearsal advances only after this resolves; a throw
   * leaves it unchanged. Throw `RehearsalTooLarge` when the edit was rejected before writing.
   */
  record: (payload: WhiteboardRuntimePayloadV1) => Promise<void>;
}

/**
 * A private whiteboard for one execution. Edits are validated and applied with the same rules as
 * the shared board, recorded through `record`, and kept in memory. It never reads or writes the
 * shared board.
 */
export function createWhiteboardRehearsal(
  options: WhiteboardRehearsalOptions,
): WhiteboardRuntimeService {
  const { stageId, sessionId, base, record } = options;
  if (stageId.length === 0) throw new Error('WHITEBOARD_RUNTIME_STAGE_ID_INVALID');
  if (sessionId.length === 0 || (base.sessionId !== null && base.sessionId !== sessionId)) {
    throw new Error('WHITEBOARD_REHEARSAL_SESSION_MISMATCH');
  }
  // Distinct from the shared session so previews of the two never share a cache entry, and the
  // shared session ID is not shown to the model.
  const label = `whiteboard-rehearsal:${randomUUID()}`;
  let whiteboard = base.whiteboard;
  let lastSeq = base.lastSeq;
  const operations = new Map<string, { digest: Sha256Digest; seq: number }>();
  // After a failed record the log may hold an edit this state lacks, so stop accepting edits.
  let recordFailed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const state = (): FoldedWhiteboardRuntimeState =>
    Object.freeze({ sessionId: lastSeq === null ? null : label, whiteboard, lastSeq });

  const assertStage = (input: string) => {
    if (input !== stageId) throw new Error('WHITEBOARD_REHEARSAL_STAGE_MISMATCH');
  };

  // Appends run one at a time, in call order, so a concurrent call never checks against a state
  // that a pending record is about to change.
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  const read: WhiteboardRuntimeService['read'] = async (input) => {
    assertStage(input);
    return state();
  };

  const append: WhiteboardRuntimeService['append'] = async (input) => {
    assertStage(input.stageId);
    if (
      input.expectedLastSeq !== null &&
      (!Number.isSafeInteger(input.expectedLastSeq) || input.expectedLastSeq < 0)
    ) {
      throw new Error('WHITEBOARD_RUNTIME_EXPECTED_LAST_SEQ_INVALID');
    }
    const payload = cloneCanonicalJson(input.payload);
    assertWhiteboardRuntimePayload(payload);
    if (payload.operation.kind === 'legacy_snapshot_imported') {
      throw new Error('WHITEBOARD_REHEARSAL_OPERATION_UNSUPPORTED');
    }
    return serialize(async () => {
      const digest = await sha256Canonical(payload);
      const existing = operations.get(payload.operationId);
      if (existing) {
        if (existing.digest !== digest) throw new Error('WHITEBOARD_RUNTIME_OPERATION_CONFLICT');
        return { committedSeq: existing.seq, state: state(), replayed: true };
      }
      if (recordFailed) throw new Error('WHITEBOARD_REHEARSAL_RECORD_FAILED');
      if (input.expectedLastSeq !== lastSeq) {
        throw new RuntimeAppendConflictError(label, input.expectedLastSeq, lastSeq);
      }
      const next = await applyWhiteboardRuntimeOperation(
        sessionId,
        whiteboard,
        payload.operation,
      ).catch((error: unknown) => {
        if (error instanceof WhiteboardRuntimeNoChangeError) {
          throw new WhiteboardRuntimeNoChangeError(error.reason, state());
        }
        throw error;
      });
      try {
        await record(payload);
      } catch (error) {
        if (!(error instanceof RehearsalTooLarge)) recordFailed = true;
        throw error;
      }
      const seq = lastSeq === null ? 0 : lastSeq + 1;
      whiteboard = next;
      lastSeq = seq;
      operations.set(payload.operationId, { digest, seq });
      return { committedSeq: seq, state: state(), replayed: false };
    });
  };

  const reconcileOperation: WhiteboardRuntimeService['reconcileOperation'] = async (
    input,
    inputPayload,
  ) => {
    assertStage(input);
    const payload = cloneCanonicalJson(inputPayload);
    assertWhiteboardRuntimePayload(payload);
    const existing = operations.get(payload.operationId);
    if (existing && existing.digest === (await sha256Canonical(payload))) {
      return { status: 'exact', committedSeq: existing.seq, state: state() };
    }
    return { status: lastSeq === null ? 'empty' : 'other', state: state() };
  };

  return Object.freeze({ rehearsal: true as const, read, append, reconcileOperation });
}
