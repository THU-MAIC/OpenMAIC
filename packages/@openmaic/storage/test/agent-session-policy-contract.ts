import { describe, expect, test } from 'vitest';

import type {
  PgAgentSessionStore,
  PgAgentSessionStoreOptions,
  Queryable,
} from '../src/agent-session/pg.js';
import { AgentSessionLeaseLostError } from '../src/agent-session/types.js';
import { makeAgentSessionInput } from './agent-session-contract.js';

const executionPolicy = {
  policy: 'single-course-v1',
  operationId: 'create-1',
  authorizationRef: 'grant-a',
  mode: 'create',
} as const;
const claim = { leaseTtlMs: 100, maxAttempts: 3 };
const capable = { ...claim, includeCourseTasks: true };

export function runAgentSessionPolicyContract(
  makeStore: (options: Partial<PgAgentSessionStoreOptions>) => PgAgentSessionStore,
  db: () => Queryable,
): void {
  describe('course task sessions', () => {
    const input = makeAgentSessionInput({ executionPolicy });
    const opening = { text: input.prompt };

    test('binds one operation per owner and requires a single matching opening before claim', async () => {
      const store = makeStore({});
      await expect(store.createSession({ ...input, existingCourse: true })).rejects.toThrow();
      await store.createSession(input);
      await expect(store.claimNextSession('early', 1, capable)).resolves.toBeNull();
      await expect(store.createSession({ ...input, id: 'duplicate' })).rejects.toThrow();
      await expect(
        store.getSessionByOperation('owner-b', executionPolicy.operationId),
      ).resolves.toBeNull();
      await store.createSession({ ...input, ownerId: 'owner-b', id: 'other', stageId: 'stage-2' });
      for (const message of [
        { text: 'Different' },
        { ...opening, courseRefs: [{ stageId: 'stage-2' }] },
      ]) {
        await expect(store.postUserMessage(input.id, message)).rejects.toThrow(/opening text/);
      }
      await store.postUserMessage(input.id, opening);
      await expect(store.postUserMessage(input.id, opening)).rejects.toThrow(/opening text/);
      await expect(
        store.appendUserMessage(input.id, { ...opening, delivery: 'queued' }),
      ).rejects.toThrow(/opening text/);
      await expect(store.softDeleteSession(input.id, input.ownerId)).resolves.toBe(false);
      await expect(
        db().query('UPDATE agent_sessions SET execution_policy = NULL WHERE id = $1', [input.id]),
      ).rejects.toThrow(/Immutable/);
      await expect(
        db().query("UPDATE agent_sessions SET stage_id = 'stage-2' WHERE id = $1", [input.id]),
      ).rejects.toThrow(/Immutable/);
      await expect(store.claimNextSession('worker', 1, capable)).resolves.toMatchObject({
        id: input.id,
        executionPolicy,
      });
      await expect(
        store.appendRunEvent(input.id, 'worker', {
          ts: 5,
          type: 'user_question',
          attempt: 1,
          data: {},
        }),
      ).rejects.toThrow(/opening text/);
      await store.finishSession(input.id, 'worker', {
        status: 'failed',
        error: 'CLARIFICATION_REQUIRED',
      });
      await expect(store.requeueSession(input.id)).resolves.toBe(false);
      const receipt = await store.getSessionByOperation(input.ownerId, executionPolicy.operationId);
      expect(receipt).toMatchObject({
        id: input.id,
        executionPolicy,
        status: 'failed',
        error: 'CLARIFICATION_REQUIRED',
      });
      expect(receipt?.awaitingAnswer).toBeUndefined();
    });

    test('isolates directed, legacy, expired and cleanly released claims and fences obsolete workers', async () => {
      let time = 1000;
      const store = makeStore({ now: () => time });
      await store.createSession(input);
      await store.postUserMessage(input.id, opening);
      await store.createSession(makeAgentSessionInput({ id: 'workbench' }));
      await expect(
        store.claimNextSession('worker', 1, { ...claim, sessionId: input.id }),
      ).resolves.toBeNull();
      await expect(
        store.claimNextSession('worker', 1, { ...capable, sessionId: 'workbench' }),
      ).resolves.toMatchObject({ id: 'workbench' });
      await store.finishSession('workbench', 'worker', { status: 'succeeded' });
      const legacyClaim = async () => {
        // UPDATE ... RETURNING was the authority before capability checks.
        const { rows } = await db().query(
          `UPDATE agent_sessions SET status='running', attempt=attempt+1,
             lease_worker_id='legacy', lease_worker_pid=1, lease_heartbeat_at=$2
           WHERE id=$1 AND deleted_at IS NULL RETURNING id`,
          [input.id, time],
        );
        expect(rows).toEqual([]);
      };
      await legacyClaim();
      const first = await store.claimNextSession('first', 1, capable);
      expect(first).toMatchObject({ id: input.id, attempt: 1, executionPolicy });
      time += claim.leaseTtlMs + 1;
      await legacyClaim();
      await expect(store.claimNextSession('ordinary', 1, claim)).resolves.toBeNull();
      const second = await store.claimNextSession('second', 2, {
        ...capable,
        sessionId: input.id,
      });
      expect(second).toMatchObject({
        id: input.id,
        attempt: 2,
        executionPolicy,
        claimReason: 'orphaned',
      });
      await expect(store.assertActiveLease(input.id, 'first', 1, db())).rejects.toBeInstanceOf(
        AgentSessionLeaseLostError,
      );
      await expect(store.finishSession(input.id, 'first', { status: 'succeeded' })).resolves.toBe(
        false,
      );
      await store.releaseLease(input.id, 'second');
      await legacyClaim();
      await expect(store.claimNextSession('ordinary', 1, claim)).resolves.toBeNull();
      await expect(store.claimNextSession('third', 3, capable)).resolves.toMatchObject({
        id: input.id,
        attempt: 2,
        executionPolicy,
      });
    });

    test('writes the final course receipt and terminal status together', async () => {
      let refuse = true;
      const store = makeStore({
        onSessionEventAppended: async (_tx, event) => {
          if (refuse && event.type === 'session_end') throw new Error('receipt unavailable');
        },
      });
      await store.createSession(input);
      await store.postUserMessage(input.id, opening);
      await store.claimNextSession('worker', 1, capable);
      const summary = {
        slides: 1,
        quizzes: 1,
        interactive: 0,
        speech: 1,
        voiced: 1,
        images: 1,
        imageEnabled: true,
        ttsEnabled: true,
      };
      const settle = () =>
        store.finishSession(input.id, 'worker', {
          status: 'succeeded',
          courseTotal: 2,
          courseSummary: summary,
          expectedAttempt: 1,
        });
      await expect(settle()).rejects.toThrow('receipt unavailable');
      expect((await store.getSession(input.id))?.status).toBe('running');
      refuse = false;
      await expect(settle()).resolves.toBe(true);
      expect((await store.getSession(input.id))?.status).toBe('succeeded');
      expect(
        (
          await db().query(
            "SELECT data FROM agent_session_events WHERE session_id=$1 AND type='session_end'",
            [input.id],
          )
        ).rows,
      ).toEqual([{ data: { status: 'succeeded', course: { total: 2, summary } } }]);
    });

    test('preserves unknown markers for refusal by the runner', async () => {
      const store = makeStore({});
      const future = { ...executionPolicy, policy: 'future' };
      await store.createSession({ ...input, executionPolicy: future });
      await store.postUserMessage(input.id, opening);
      await expect(store.claimNextSession('ordinary', 1, claim)).resolves.toBeNull();
      await expect(store.claimNextSession('capable', 1, capable)).resolves.toMatchObject({
        executionPolicy: future,
      });
    });
  });
}
