import { describe, expect, test } from 'vitest';

import type { AgentSessionContractStore } from './agent-session-contract.js';
import { makeAgentSessionInput } from './agent-session-contract.js';

/**
 * Locking semantics shared by database-backed implementations. Embedded
 * single-connection engines run the stale-takeover and generation checks;
 * only a multi-connection PostgreSQL harness enables the races whose result
 * depends on real row-lock waits.
 */
export function runAgentSessionConcurrencyContract(
  name: string,
  makeStore: () => AgentSessionContractStore,
  options: { genuineConcurrency: boolean },
): void {
  describe(`AgentSession concurrency contract: ${name}`, () => {
    test('steals a released or stale lease and preserves the claim watermark', async () => {
      const store = makeStore();
      await store.createSession(makeAgentSessionInput());
      const first = await store.claimNextSession('worker-a', 101, {
        leaseTtlMs: 10_000,
        maxAttempts: 3,
      });
      expect(first).toMatchObject({ attempt: 1, claimSeq: 0 });
      await store.appendUserMessage('session-1', { text: 'Pending', delivery: 'steer' });
      await store.releaseLease('session-1', 'worker-a');

      const stolen = await store.claimNextSession('worker-b', 102, {
        leaseTtlMs: 10_000,
        maxAttempts: 3,
      });
      expect(stolen).toMatchObject({
        attempt: 1,
        claimReason: 'orphaned',
        claimSeq: 1,
        lease: { workerId: 'worker-b' },
      });
      expect(
        await store.appendRunEvent('session-1', 'worker-a', {
          ts: 2,
          attempt: 1,
          type: 'late',
          data: null,
        }),
      ).toBeNull();
      expect(await store.heartbeat('session-1', 'worker-a')).toBe(false);
    });

    test('does not charge clean park and takeover cycles to the attempt cap', async () => {
      const store = makeStore();
      await store.createSession(makeAgentSessionInput());

      let claim = await store.claimNextSession('worker-0', 100, {
        leaseTtlMs: 10_000,
        maxAttempts: 5,
      });
      expect(claim).toMatchObject({ attempt: 1, claimReason: 'queued' });

      for (let cycle = 0; cycle < 6; cycle += 1) {
        await store.releaseLease('session-1', `worker-${cycle}`);
        const workerId = `worker-${cycle + 1}`;
        claim = await store.claimNextSession(workerId, 101 + cycle, {
          leaseTtlMs: 10_000,
          maxAttempts: 5,
        });
        expect(claim).toMatchObject({ attempt: 1, claimReason: 'orphaned' });
      }

      expect(await store.getSession('session-1')).toMatchObject({
        status: 'running',
        attempt: 1,
      });
    });

    test('charges abandoned lease takeovers to the attempt cap', async () => {
      const store = makeStore();
      await store.createSession(makeAgentSessionInput());

      let claim = await store.claimNextSession('worker-0', 100, {
        leaseTtlMs: 10_000,
        maxAttempts: 5,
      });
      expect(claim).toMatchObject({ attempt: 1, claimReason: 'queued' });

      for (let cycle = 0; cycle < 6; cycle += 1) {
        const workerId = `worker-${cycle + 1}`;
        // A negative TTL deterministically treats the still-owned lease as
        // stale without cleanly releasing it through the store contract.
        claim = await store.claimNextSession(workerId, 101 + cycle, {
          leaseTtlMs: -1,
          maxAttempts: 5,
        });
        expect(claim).toMatchObject({ attempt: cycle + 2, claimReason: 'orphaned' });
      }

      expect(await store.getSession('session-1')).toMatchObject({
        status: 'running',
        attempt: 7,
      });
    });

    test.skipIf(!options.genuineConcurrency)(
      'allows exactly one worker to win a simultaneous claim',
      async () => {
        const store = makeStore();
        await store.createSession(makeAgentSessionInput());
        const [left, right] = await Promise.all([
          store.claimNextSession('worker-a', 101, { leaseTtlMs: 10_000, maxAttempts: 3 }),
          store.claimNextSession('worker-b', 102, { leaseTtlMs: 10_000, maxAttempts: 3 }),
        ]);
        expect([left, right].filter(Boolean)).toHaveLength(1);
        expect((await store.getSession('session-1'))?.attempt).toBe(1);
      },
    );

    test.skipIf(!options.genuineConcurrency)(
      'keeps a message and a cancel at the same time free of a smoke-test deadlock',
      async () => {
        const store = makeStore();
        await store.createSession(makeAgentSessionInput());
        await Promise.all([
          store.postUserMessage('session-1', { text: 'Concurrent message' }),
          store.requestCancel('session-1'),
        ]);
        expect(await store.listUserMessages('session-1')).toHaveLength(1);
      },
    );

    test.skipIf(!options.genuineConcurrency)(
      'keeps mergeOwner and cross-owner writes result-consistent under concurrent contention',
      async () => {
        const store = makeStore();
        await store.createSession(makeAgentSessionInput());
        await store.createSession(
          makeAgentSessionInput({ id: 'session-2', ownerId: 'owner-b', stageId: 'stage-2' }),
        );
        await store.createSession(
          makeAgentSessionInput({ id: 'session-3', ownerId: 'owner-b', stageId: 'stage-3' }),
        );
        // This is a result-consistency probe, not a deadlock probe. Every
        // writer in this package uses a single lock order (the parent session
        // row before its child rows), so no opposite-order path exists for this
        // race to exercise a deadlock. What it does verify: all three
        // transactions commit, and the merged owner holds every session.
        await Promise.all([
          store.mergeOwner('owner-a', 'owner-b'),
          store.requestCancel('session-2'),
          store.postUserMessage('session-3', { text: 'Concurrent message' }),
        ]);
        expect(await store.listSessionsByOwner('owner-a')).toEqual([]);
        expect((await store.listSessionsByOwner('owner-b')).map((session) => session.id)).toEqual([
          'session-1',
          'session-2',
          'session-3',
        ]);
      },
    );
  });
}
