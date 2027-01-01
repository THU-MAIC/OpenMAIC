/**
 * The `generations` resource over the Runtime's HTTP entry on PostgreSQL. The
 * step services are fakes; the kernel, the run store, its event log and the
 * hooks are real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  readFrames,
  RuntimeApiError,
  type GenerationEvent,
  type GenerationStreamFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import {
  GenerationList,
  GenerationSnapshot,
  GenerationStreamFrame as FrameSchema,
} from '@/runtime/contract';
import type { Queryable } from '@openmaic/storage/document/pg';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { lockOwnerIdentities } from '@/lib/persistence/owner-merges';
import {
  configureGenerationRunHooks,
  type GenerationStartContext,
  type GenerationStartDecision,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { openRunStreamsOf } from '@/lib/server/generation/run/sse';
import {
  compactFinishedGenerationRuns,
  confirmGenerationRunOutline,
  createGenerationRunOnce,
  generateRunId,
  discardGenerationRun,
  holdGenerationRunOutline,
  retryGenerationRun,
  readGenerationRunEvents,
} from '@/lib/server/generation/run/store';
import { hasAgentEventWakeupSubscriber } from '@/lib/server/agent-runtime/event-notify-bus';
import {
  setDeploymentConfigForTests,
  setWorkspaceLayerLoaderForTests,
} from '@/lib/server/model-config/runtime';
import { Value } from 'typebox/value';

import { uploadMaterial } from '../../server/materials/_upload';

import {
  bootKernel,
  drive,
  fakeServices,
  framesUntil,
  MODEL_CONFIG,
  OUTLINES,
  type Kernel,
} from './_kernel';

const UNKNOWN = 'run-AAAAAAAAAAAAAAAA';
const UNTIL = { timeout: 10_000, interval: 20 };
const body = { requirement: 'Teach photosynthesis' };

const isEvent = (frame: GenerationStreamFrame): frame is GenerationEvent => 'generationId' in frame;
const caughtUp = (frame: GenerationStreamFrame) => frame.type === 'caught_up';

let serial = 0;
/** An owner no other test uses. */
const owner = () => `user-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code, message } = error as RuntimeApiError;
  return { status, code, message };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('generations over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_generations_test');
  });

  beforeEach(() => {
    vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '50');
    setDeploymentConfigForTests(MODEL_CONFIG);
    resetGenerationRunHooksForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
  });

  afterAll(async () => {
    setDeploymentConfigForTests();
    await kernel?.close();
  });

  async function runCount(ownerId: string): Promise<number> {
    const result = await kernel.pool.query(
      'SELECT count(*)::int AS n FROM generation_runs WHERE owner_id = $1',
      [ownerId],
    );
    return result.rows[0].n;
  }

  /** A generation waiting for its outline. */
  async function waiting(client: RuntimeClient, key = 'start') {
    const { resource } = await client.startGeneration({ idempotencyKey: key, body });
    expect(await drive(resource.id)).toBe('waiting');
    return resource.id;
  }

  it('lists the resource among its features', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('generations');
  });

  it('generates a course from start to completion', async () => {
    const client = kernel.local;
    const receipt = await client.startGeneration({ idempotencyKey: 'whole-course', body });
    expect(receipt).toEqual({
      idempotencyKey: 'whole-course',
      duplicate: false,
      resource: { type: 'generation', id: expect.stringMatching(/^run-/) },
      seq: 1,
      state: 'preparing',
    });
    const { id } = receipt.resource;
    expect(await drive(id)).toBe('waiting');
    const snapshot = await client.getGenerationSnapshot({ id });
    expect(snapshot).toMatchObject({
      id,
      state: 'awaiting_outline_confirmation',
      input: { ...body, outlineReview: 'wait' },
      outline: { revision: 1, courseTitle: 'Plants' },
      media: {},
    });
    expect(Value.Check(GenerationSnapshot, snapshot)).toBe(true);

    const confirmed = await client.confirmGenerationOutline({
      id,
      idempotencyKey: 'confirm',
      body: { outlineRevision: 1 },
    });
    expect(confirmed.seq).toBe(snapshot.seq + 2);
    expect(await drive(id)).toBe('completed');
    expect(await client.getGenerationSnapshot({ id })).toMatchObject({
      state: 'completed',
      stageId: expect.stringMatching(/^stage-/),
      progress: { scenesTotal: 2, scenesCompleted: 2 },
    });
  });

  it('lists the active generations of the caller only', async () => {
    const client = kernel.as(owner());
    expect(await client.listGenerations()).toEqual({
      generations: [],
      limits: { maxActive: expect.any(Number), maxWaiting: expect.any(Number) },
    });
    const outlined = await waiting(client, 'a');
    const completed = await waiting(client, 'b');
    await client.confirmGenerationOutline({
      id: completed,
      idempotencyKey: 'confirm',
      body: { outlineRevision: 1 },
    });
    expect(await drive(completed)).toBe('completed');
    const { resource: cancelled } = await client.startGeneration({ idempotencyKey: 'c', body });
    await client.cancelGeneration({ id: cancelled.id, idempotencyKey: 'cancel' });
    const { resource: started } = await client.startGeneration({ idempotencyKey: 'd', body });
    await waiting(kernel.as(owner()));

    const list = await client.listGenerations();
    expect(Value.Check(GenerationList, list)).toBe(true);
    expect(list.generations.map(({ id, state }) => [id, state])).toEqual([
      [outlined, 'awaiting_outline_confirmation'],
      [started.id, 'preparing'],
    ]);
    const { media: _media, ...snapshot } = await client.getGenerationSnapshot({ id: outlined });
    expect(list.generations[0]).toEqual(snapshot);
  });

  describe('starting once per key', () => {
    it('creates one run for two starts at once with the same key', async () => {
      const id = owner();
      const receipts = await Promise.all(
        Array.from({ length: 5 }, () =>
          kernel.as(id).startGeneration({ idempotencyKey: 'same', body }),
        ),
      );
      expect(new Set(receipts.map((receipt) => receipt.resource.id)).size).toBe(1);
      expect(receipts.filter((receipt) => !receipt.duplicate)).toHaveLength(1);
      expect(new Set(receipts.map((receipt) => receipt.seq))).toEqual(new Set([1]));
      expect(await runCount(id)).toBe(1);
    });

    it('answers the original receipt after the run moved on', async () => {
      const client = kernel.as(owner());
      const id = await waiting(client);
      // The same content, with its defaults written out and its fields in another order.
      const again = await client.startGeneration({
        idempotencyKey: 'start',
        body: { outlineReview: 'wait', interactive: false, ...body },
      });
      expect(again).toEqual({
        idempotencyKey: 'start',
        duplicate: true,
        resource: { type: 'generation', id },
        seq: 1,
        state: 'preparing',
      });
    });

    it('refuses the key with another content, and keeps keys apart by owner', async () => {
      const [first, second] = [owner(), owner()];
      const mine = await kernel.as(first).startGeneration({ idempotencyKey: 'k', body });
      expect(
        await refusal(
          kernel
            .as(first)
            .startGeneration({ idempotencyKey: 'k', body: { requirement: 'Something else' } }),
        ),
      ).toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
      const theirs = await kernel.as(second).startGeneration({ idempotencyKey: 'k', body });
      expect(theirs.duplicate).toBe(false);
      expect(theirs.resource.id).not.toBe(mine.resource.id);
      expect(await runCount(first)).toBe(1);
    });

    it('repeats a start that the limit, the host and the models would refuse now', async () => {
      const id = owner();
      const client = kernel.as(id);
      vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '1');
      const authorizeStart = vi.fn(async () => ({ allow: true as const }));
      configureGenerationRunHooks({ name: 'host', authorizeStart });
      const first = await client.startGeneration({ idempotencyKey: 'k', body });
      expect(authorizeStart).toHaveBeenCalledTimes(1);

      expect(
        await refusal(client.startGeneration({ idempotencyKey: 'other', body })),
      ).toMatchObject({ status: 429, code: 'ACTIVE_RUN_LIMIT' });
      // Asked first: its answer may set another limit.
      expect(authorizeStart).toHaveBeenCalledTimes(2);
      authorizeStart.mockImplementation(async () => {
        throw new Error('must not be asked again');
      });
      setDeploymentConfigForTests({
        ...MODEL_CONFIG,
        layer: {
          source: 'deployment',
          config: { providers: { main: { preset: 'openai', apiKey: 'k' } }, slots: {} },
        },
      });
      expect(await client.startGeneration({ idempotencyKey: 'k', body })).toEqual({
        ...first,
        duplicate: true,
      });
      expect(await runCount(id)).toBe(1);
    });

    it('asks the host about both of two starts at once with one key, and creates one run', async () => {
      const id = owner();
      const client = kernel.as(id);
      const announced: string[] = [];
      let bothAsked!: () => void;
      const asked = new Promise<void>((resolve) => (bothAsked = resolve));
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async ({ runId }) => {
          if (announced.push(runId) === 2) bothAsked();
          await asked;
          return { allow: true };
        },
      });
      const start = () => client.startGeneration({ idempotencyKey: 'k', body });
      const receipts = await Promise.all([start(), start()]);
      expect(new Set(announced).size).toBe(2);
      expect(receipts.map(({ duplicate }) => duplicate).sort()).toEqual([false, true]);
      expect(receipts[0]!.resource).toEqual(receipts[1]!.resource);
      expect(announced).toContain(receipts[0]!.resource.id);
      expect(await runCount(id)).toBe(1);
    });

    it('starts nothing when the host could not be asked, and the key can be used again', async () => {
      const id = owner();
      const client = kernel.as(id);
      const authorizeStart = vi
        .fn()
        .mockRejectedValueOnce(new Error('the check is unavailable'))
        .mockResolvedValueOnce({ allow: false, status: 302, code: 'INVALID_STATUS', message: 'm' })
        .mockResolvedValue({ allow: true });
      configureGenerationRunHooks({ name: 'host', authorizeStart });
      const start = () => client.startGeneration({ idempotencyKey: 'k', body });
      for (let asked = 0; asked < 2; asked += 1) {
        expect(await refusal(start())).toMatchObject({ status: 500, code: 'START_CHECK_FAILED' });
      }
      expect(await runCount(id)).toBe(0);
      expect((await start()).duplicate).toBe(false);
    });

    it('does not refuse a start whose key was accepted while the host was asked', async () => {
      const id = owner();
      const client = kernel.as(id);
      const start = () => client.startGeneration({ idempotencyKey: 'k', body });
      let accepted: Awaited<ReturnType<typeof start>> | undefined;
      let calls = 0;
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async () => {
          calls += 1;
          if (calls === 2) return { allow: true };
          accepted = await start();
          return { allow: false, status: 402, code: 'QUOTA_USED_UP', message: 'Used up' };
        },
      });
      expect(await start()).toEqual({ ...accepted, duplicate: true });
      expect(calls).toBe(2);
      expect(await runCount(id)).toBe(1);
    });

    it('repeats a start whose material is gone since', async () => {
      const account = owner();
      const materialId = await uploadMaterial(account, 'notes.md', '# Notes');
      const client = kernel.as(account);
      const input = { ...body, materialIds: [materialId] };
      const first = await client.startGeneration({ idempotencyKey: 'k', body: input });
      await kernel.pool.query('DELETE FROM owner_material WHERE id = $1', [materialId]);
      expect(await client.startGeneration({ idempotencyKey: 'k', body: input })).toEqual({
        ...first,
        duplicate: true,
      });
      expect(
        await refusal(client.startGeneration({ idempotencyKey: 'k2', body: input })),
      ).toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
    });

    it('starts no course from a file the host refused', async () => {
      const account = owner();
      const materialId = await uploadMaterial(account, 'notes.md', '# Notes');
      await kernel.pool.query('UPDATE owner_material SET extraction = $2 WHERE id = $1', [
        materialId,
        { status: 'failed', reasonCode: 'refused', retryable: false },
      ]);
      const start = { idempotencyKey: 'k', body: { ...body, materialIds: [materialId] } };
      const refused = await refusal(kernel.as(account).startGeneration(start));
      expect(refused).toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
      expect(refused.message).toContain('cannot be used');
    });

    it('does not use a key up on a refused start', async () => {
      const client = kernel.as(owner());
      vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '1');
      const busy = await client.startGeneration({ idempotencyKey: 'busy', body });
      const next = { idempotencyKey: 'next', body };
      expect((await refusal(client.startGeneration(next))).status).toBe(429);
      await client.cancelGeneration({ id: busy.resource.id, idempotencyKey: 'stop' });
      expect((await client.startGeneration(next)).duplicate).toBe(false);
    });

    it('still answers for the account an owner was claimed into', async () => {
      const anonymous = 'anon:6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c';
      const account = owner();
      const first = await kernel.as(anonymous).startGeneration({ idempotencyKey: 'k', body });
      const { id } = first.resource;
      expect((await refusal(kernel.as(account).getGenerationSnapshot({ id }))).status).toBe(404);
      await claimOwner(anonymous, account, { toKind: 'user' });

      expect(await kernel.as(account).startGeneration({ idempotencyKey: 'k', body })).toEqual({
        ...first,
        duplicate: true,
      });
      expect(await kernel.as(account).getGenerationSnapshot({ id })).toMatchObject({ id });
      const frames = await framesUntil<GenerationStreamFrame>(
        await kernel.as(account).streamGenerationEvents({ id }),
        caughtUp,
      );
      expect(frames.filter(isEvent).map((event) => event.seq)).toEqual([1]);
      expect(
        (await kernel.as(account).cancelGeneration({ id, idempotencyKey: 'c' })).duplicate,
      ).toBe(false);
    });
  });

  describe('of an identity claimed into an account', () => {
    const RETIRED = { status: 403, code: 'OWNER_RETIRED' };
    const visitor = () => `anon:${crypto.randomUUID()}`;
    const claim = (from: string, to: string) => claimOwner(from, to, { toKind: 'user' });

    it('refuses every operation of the identity, and serves them to the account', async () => {
      const anonymous = visitor();
      const account = owner();
      const old = kernel.as(anonymous);
      const now = kernel.as(account);
      const id = await waiting(old, 'first');
      await claim(anonymous, account);

      const confirm = { id, idempotencyKey: 'confirm', body: { outlineRevision: 1 } };
      const operations: Record<string, () => Promise<unknown>> = {
        list: () => old.listGenerations(),
        snapshot: () => old.getGenerationSnapshot({ id }),
        'unknown snapshot': () => old.getGenerationSnapshot({ id: UNKNOWN }),
        events: () => old.streamGenerationEvents({ id }),
        start: () => old.startGeneration({ idempotencyKey: 'new', body }),
        media: () =>
          old.startMediaGeneration({
            idempotencyKey: 'media',
            body: { courseId: 'course', elementIds: ['image'] },
          }),
        'repeated start': () => old.startGeneration({ idempotencyKey: 'first', body }),
        confirm: () => old.confirmGenerationOutline(confirm),
        hold: () => old.holdGenerationOutline({ id, idempotencyKey: 'hold' }),
        retry: () => old.retryGeneration({ id, idempotencyKey: 'retry', body: {} }),
        cancel: () => old.cancelGeneration({ id, idempotencyKey: 'cancel' }),
      };
      const answers: Record<string, unknown> = {};
      for (const [name, call] of Object.entries(operations)) {
        answers[name] = await call().then(
          () => 'accepted',
          ({ status, code }: RuntimeApiError) => ({ status, code }),
        );
      }
      expect(answers).toEqual(
        Object.fromEntries(Object.keys(operations).map((name) => [name, RETIRED])),
      );
      expect(await runCount(anonymous)).toBe(1);

      expect((await now.listGenerations()).generations.map((run) => run.id)).toEqual([id]);
      expect((await now.getGenerationSnapshot({ id })).state).toBe('awaiting_outline_confirmation');
      expect(await now.confirmGenerationOutline(confirm)).toMatchObject({ duplicate: false });
      expect(await drive(id)).toBe('completed');
      expect((await now.listCourses()).courses).toHaveLength(1);
    });

    it('refuses a start and each command in their own transactions', async () => {
      const anonymous = visitor();
      const id = await waiting(kernel.as(anonymous));
      await claim(anonymous, owner());
      const input = { ...body, materialIds: [], interactive: false, taskEngine: false };
      const run = { ...input, agents: { mode: 'auto' }, outlineReview: 'wait' } as const;
      const limits = { maxActiveRunsPerOwner: 50, maxWaitingRunsPerOwner: 50 };
      const key = (commandId: string) => ({ commandId });
      for (const write of [
        () => createGenerationRunOnce(anonymous, run, 'other', { ...limits, id: generateRunId() }),
        () =>
          confirmGenerationRunOutline(id, anonymous, { ...key('a'), outlineRevision: 1 }, limits),
        () => holdGenerationRunOutline(id, anonymous, key('b')),
        () => retryGenerationRun(id, anonymous, key('c'), limits),
        () => discardGenerationRun(id, anonymous, key('d')),
      ]) {
        await expect(write()).rejects.toMatchObject({ code: 'OWNER_RETIRED' });
      }
      expect(await runCount(anonymous)).toBe(1);
    });

    it('answers a command busy while the claim holds the identity', async () => {
      vi.stubEnv('OWNER_WRITE_LOCK_WAIT_MS', '100');
      const anonymous = visitor();
      const id = await waiting(kernel.as(anonymous));
      const holder = await kernel.pool.connect();
      try {
        await holder.query('BEGIN');
        await lockOwnerIdentities(holder as unknown as Queryable, [anonymous], 'exclusive');
        const held = kernel.as(anonymous).cancelGeneration({ id, idempotencyKey: 'cancel' });
        expect(await refusal(held)).toMatchObject({ status: 503, code: 'OWNER_BUSY' });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect((await kernel.as(anonymous).getGenerationSnapshot({ id })).state).not.toBe('ended');
    });

    it('finishes a generation that was executing, for the account', async () => {
      const anonymous = visitor();
      const account = owner();
      const started = await kernel.as(anonymous).startGeneration({
        idempotencyKey: 'k',
        body: { ...body, outlineReview: 'auto' },
      });
      const { id } = started.resource;
      let reached = () => {};
      let release = () => {};
      const executing = new Promise<void>((resolve) => (reached = resolve));
      const held = new Promise<void>((resolve) => (release = resolve));
      const fakes = fakeServices();
      const execution = drive(id, {
        ...fakes,
        sceneContent: async (...args) => {
          reached();
          await held;
          return fakes.sceneContent(...args);
        },
      });
      await executing;
      await claim(anonymous, account);
      release();
      expect(await execution).toBe('completed');
      const { stageId } = await kernel.as(account).getGenerationSnapshot({ id });
      const { courses } = await kernel.as(account).listCourses();
      expect(courses.map((course) => course.id)).toEqual([stageId]);
    });

    it('ends an open event stream before the next event', async () => {
      const anonymous = visitor();
      const account = owner();
      const id = await waiting(kernel.as(anonymous));
      const frames: GenerationStreamFrame[] = [];
      const stream = (async () => {
        const opened = await kernel.as(anonymous).streamGenerationEvents({ id });
        for await (const frame of readFrames<GenerationStreamFrame>(opened)) frames.push(frame);
      })();
      await vi.waitFor(() => expect(frames.some(caughtUp)).toBe(true), UNTIL);
      const before = frames.length;
      await claim(anonymous, account);
      await kernel.as(account).confirmGenerationOutline({
        id,
        idempotencyKey: 'confirm',
        body: { outlineRevision: 1 },
      });
      await expect(
        Promise.race([
          stream.then(() => 'ended'),
          new Promise((resolve) => setTimeout(() => resolve('open'), 8_000)),
        ]),
      ).resolves.toBe('ended');
      expect(frames).toHaveLength(before);
      await vi.waitFor(() => expect(openRunStreamsOf(anonymous)).toBe(0), UNTIL);
    }, 20_000);

    it('looks nothing up for an owner that is no visitor', async () => {
      const client = kernel.as(owner());
      const id = await waiting(client);
      const query = vi.spyOn(kernel.pool, 'query');
      try {
        await client.listGenerations();
        await client.getGenerationSnapshot({ id });
        await framesUntil(await client.streamGenerationEvents({ id }), caughtUp);
        const asked = query.mock.calls.map(([sql]) => String(sql));
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.filter((sql) => /^SELECT to_owner_id FROM owner_merges/.test(sql))).toEqual(
          [],
        );
      } finally {
        query.mockRestore();
      }
    });
  });

  describe('commands', () => {
    it('cancels once, and repeats the answer afterwards', async () => {
      const client = kernel.as(owner());
      const { resource } = await client.startGeneration({ idempotencyKey: 'start', body });
      const { id } = resource;
      const cancel = { id, idempotencyKey: 'cancel' };
      const receipts = await Promise.all([
        client.cancelGeneration(cancel),
        client.cancelGeneration(cancel),
      ]);
      expect(receipts.map((receipt) => receipt.duplicate).sort()).toEqual([false, true]);
      expect(receipts[0]!.seq).toBe(receipts[1]!.seq);
      const { state, seq } = await client.getGenerationSnapshot({ id });
      expect(state).toBe('ended');
      expect(await client.cancelGeneration(cancel)).toMatchObject({ duplicate: true, seq });
      // The key names this cancel only.
      expect(
        await refusal(client.retryGeneration({ id, idempotencyKey: 'cancel', body: {} })),
      ).toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('compares a key across the generations of an owner and by content', async () => {
      const client = kernel.as(owner());
      const [one, two] = [await waiting(client, 's1'), await waiting(client, 's2')];
      const confirm = (id: string, idempotencyKey: string, outlines?: typeof OUTLINES) =>
        client.confirmGenerationOutline({
          id,
          idempotencyKey,
          body: { outlineRevision: 1, ...(outlines ? { outlines } : {}) },
        });
      const reused = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
      // The key that started it.
      expect(await refusal(confirm(one, 's1'))).toMatchObject(reused);
      const first = await confirm(one, 'k');
      expect(await confirm(one, 'k')).toEqual({ ...first, duplicate: true });
      expect(await refusal(confirm(one, 'k', OUTLINES.slice(0, 1)))).toMatchObject(reused);
      expect(await refusal(confirm(two, 'k'))).toMatchObject(reused);
      expect(await client.getGenerationSnapshot({ id: two })).toMatchObject({
        state: 'awaiting_outline_confirmation',
      });
    });

    it('repeats a command the web route or an earlier release accepted', async () => {
      const id = owner();
      const client = kernel.as(id);
      const run = await waiting(client);
      const web = await confirmGenerationRunOutline(
        run,
        id,
        { commandId: 'web', outlineRevision: 1 },
        { maxActiveRunsPerOwner: 50 },
      );
      const again = () =>
        client.confirmGenerationOutline({
          id: run,
          idempotencyKey: 'web',
          body: { outlineRevision: 1 },
        });
      expect(await again()).toMatchObject({ duplicate: true, seq: web!.seq });
      await kernel.pool.query(
        "UPDATE generation_run_commands SET request_hash = NULL WHERE command_id = 'web'",
      );
      expect(await again()).toMatchObject({ duplicate: true, seq: web!.seq });
    });

    it('holds a countdown outline, and retries a paused step', async () => {
      const client = kernel.as(owner());
      const { resource } = await client.startGeneration({
        idempotencyKey: 'start',
        body: { ...body, outlineReview: 'countdown' },
      });
      const { id } = resource;
      const held = await client.holdGenerationOutline({ id, idempotencyKey: 'hold' });
      expect(await client.holdGenerationOutline({ id, idempotencyKey: 'hold' })).toEqual({
        ...held,
        duplicate: true,
      });
      expect((await client.getGenerationSnapshot({ id })).input.outlineReview).toBe('wait');
      expect(
        await refusal(client.retryGeneration({ id, idempotencyKey: 'early', body: {} })),
      ).toMatchObject({ status: 409, code: 'RUN_STATE_CONFLICT' });

      const { fakeServices } = await import('./_kernel');
      const failing = fakeServices({
        outline: async () => {
          throw new Error('The model is down');
        },
      });
      expect(await drive(id, failing)).toBe('paused');
      const paused = await client.getGenerationSnapshot({ id });
      expect(paused.error).toMatchObject({ step: 'outline', failureSeq: expect.any(Number) });
      const retried = await client.retryGeneration({ id, idempotencyKey: 'retry', body: {} });
      expect(retried).toMatchObject({ duplicate: false, seq: paused.seq + 1 });
      expect(await drive(id)).toBe('waiting');
      expect(await client.retryGeneration({ id, idempotencyKey: 'retry', body: {} })).toEqual({
        ...retried,
        duplicate: true,
      });
    });

    it('refuses to go on with a model the deployment does not authorize, but not a repeat', async () => {
      const client = kernel.as(owner());
      const [one, two] = [await waiting(client, 's1'), await waiting(client, 's2')];
      const confirm = (id: string) =>
        client.confirmGenerationOutline({
          id,
          idempotencyKey: `confirm-${id}`,
          body: { outlineRevision: 1 },
        });
      const accepted = await confirm(one);
      setWorkspaceLayerLoaderForTests(async () => ({
        source: 'workspace',
        config: { slots: { llm: 'main:unlisted' } },
      }));
      try {
        expect(await refusal(confirm(two))).toMatchObject({
          status: 403,
          code: 'PROVIDER_DISABLED',
        });
        expect(await confirm(one)).toEqual({ ...accepted, duplicate: true });
      } finally {
        setWorkspaceLayerLoaderForTests();
      }
    });

    it('refuses to cancel a generation that has its course', async () => {
      const client = kernel.as(owner());
      const { resource } = await client.startGeneration({
        idempotencyKey: 'start',
        body: { ...body, outlineReview: 'auto' },
      });
      expect(await drive(resource.id)).toBe('completed');
      expect(
        await refusal(client.cancelGeneration({ id: resource.id, idempotencyKey: 'c' })),
      ).toMatchObject({ status: 409, code: 'RUN_STATE_CONFLICT' });
    });
  });

  it('gives the host’s authorizeStart the start without the runtime’s credentials', async () => {
    let seen: GenerationStartContext | undefined;
    configureGenerationRunHooks({
      name: 'host',
      authorizeStart: async (context) => {
        seen = context;
        return {
          allow: false,
          status: 402,
          code: 'QUOTA_USED_UP',
          message: 'The quota is used up',
          headers: { 'Retry-After': '60', 'Content-Length': '1' },
        };
      },
    });
    const id = owner();
    for (const credential of ['service', 'local'] as const) {
      const init = {
        method: 'POST',
        headers: { 'idempotency-key': 'k', 'x-request-source': 'cli' },
        body: JSON.stringify(body),
      };
      const response =
        credential === 'service'
          ? await kernel.fetch(id, '/v1/generations', init)
          : await fetch(`${kernel.connection.url}/v1/generations`, {
              ...init,
              headers: { ...init.headers, authorization: `Bearer ${kernel.connection.token}` },
            });
      expect(response.status).toBe(402);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(await response.json()).toEqual({
        error: { code: 'QUOTA_USED_UP', message: 'The quota is used up' },
      });
      expect(seen).toMatchObject({
        origin: 'generation-runs',
        ownerId: credential === 'service' ? id : 'local',
        principal: { ownerId: credential === 'service' ? id : 'local' },
      });
      const headers = Object.fromEntries(seen!.headers);
      expect(headers).toMatchObject({ 'x-request-source': 'cli' });
      expect(headers).not.toHaveProperty('authorization');
      expect(headers).not.toHaveProperty('cookie');
      expect(headers).not.toHaveProperty('x-openmaic-principal');
      expect(JSON.stringify(headers)).not.toContain(kernel.connection.token);
    }
    expect(await runCount(id)).toBe(0);
  });

  describe('a host that is asked about confirmations and Retries', () => {
    const used = { allow: false as const, status: 402, code: 'QUOTA', message: 'Used up' };
    /** What of a run a refused command must leave as it was. */
    const stored = async (id: string) => ({
      run: (await kernel.pool.query('SELECT * FROM generation_runs WHERE id = $1', [id])).rows,
      events: await readGenerationRunEvents(id, 0),
    });
    const steps = {
      'confirm-outline': async (client: RuntimeClient) => {
        const id = await waiting(client);
        return {
          id,
          send: (key: string) =>
            client.confirmGenerationOutline({
              id,
              idempotencyKey: key,
              body: { outlineRevision: 1 },
            }),
        };
      },
      retry: async (client: RuntimeClient) => {
        const { resource } = await client.startGeneration({ idempotencyKey: 'start', body });
        const { fakeServices } = await import('./_kernel');
        const failing = fakeServices({
          outline: async () => {
            throw new Error('The model is down');
          },
        });
        expect(await drive(resource.id, failing)).toBe('paused');
        return {
          id: resource.id,
          send: (key: string) =>
            client.retryGeneration({ id: resource.id, idempotencyKey: key, body: {} }),
        };
      },
      'retry of one image': async (client: RuntimeClient) => {
        const id = await waiting(client);
        await client.confirmGenerationOutline({
          id,
          idempotencyKey: 'confirm',
          body: { outlineRevision: 1 },
        });
        expect(await drive(id)).toBe('completed');
        await kernel.pool.query(
          "INSERT INTO generation_run_steps (run_id, step_id, output) VALUES ($1, 'media:img_1', $2)",
          [id, { mediaType: 'image', status: 'failed', message: 'busy' }],
        );
        return {
          id,
          send: (key: string) =>
            client.retryGeneration({
              id,
              idempotencyKey: key,
              body: { media: { elementId: 'img_1' } },
            }),
        };
      },
    };

    it.each(Object.keys(steps) as (keyof typeof steps)[])(
      'changes nothing when it refuses the %s, and asks once about one it allows',
      async (step) => {
        const account = owner();
        const asked: GenerationStartContext[] = [];
        let answer: () => Promise<GenerationStartDecision> = async () => ({
          allow: true,
          attributes: { plan: 'first' },
        });
        configureGenerationRunHooks({
          name: 'host',
          authorizeStart: (context) => {
            asked.push(context);
            return answer();
          },
        });
        const { id, send } = await steps[step](kernel.as(account));
        const before = await stored(id);
        asked.length = 0;

        answer = async () => used;
        expect(await refusal(send('k'))).toMatchObject({
          status: 402,
          code: 'QUOTA',
          message: 'Used up',
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        answer = () => Promise.reject(new Error('The host is down'));
        expect((await refusal(send('k'))).status).toBe(500);
        vi.restoreAllMocks();
        expect(await stored(id)).toEqual(before);

        // The key was not used up.
        answer = async () => ({ allow: true });
        const receipt = await send('k');
        expect(receipt.duplicate).toBe(false);
        expect(asked).toHaveLength(3);
        const media = step === 'retry of one image' && { media: { elementId: 'img_1' } };
        expect(asked[2]).toMatchObject({
          action: step === 'confirm-outline' ? step : 'retry',
          runId: id,
          ownerId: account,
          principal: { ownerId: account },
          input: { requirement: body.requirement },
          attributes: { plan: 'first' },
          ...media,
        });
        if (!media) expect(asked[2]).not.toHaveProperty('media');

        answer = () => Promise.reject(new Error('must not be asked again'));
        expect(await send('k')).toEqual({ ...receipt, duplicate: true });
        expect(asked).toHaveLength(3);
        // Left out, the attributes stay.
        expect((await stored(id)).run[0].host_attributes).toEqual({ plan: 'first' });
      },
    );

    it('is not asked about a run of somebody else or one the command does not fit', async () => {
      const client = kernel.as(owner());
      const id = await waiting(client);
      const authorizeStart = vi.fn(async () => used);
      resetGenerationRunHooksForTests();
      configureGenerationRunHooks({ name: 'host', authorizeStart });
      const confirm = (as: RuntimeClient, outlineRevision: number) =>
        as.confirmGenerationOutline({ id, idempotencyKey: 'k', body: { outlineRevision } });
      expect((await refusal(confirm(kernel.as(owner()), 1))).status).toBe(404);
      expect(await refusal(confirm(client, 2))).toMatchObject({ code: 'RUN_STATE_CONFLICT' });
      expect(
        await refusal(client.retryGeneration({ id, idempotencyKey: 'r', body: {} })),
      ).toMatchObject({ code: 'RUN_STATE_CONFLICT' });
      expect(authorizeStart).not.toHaveBeenCalled();
    });

    it('replaces the attributes of the run when it gives new ones', async () => {
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async ({ action }) => ({ allow: true, attributes: { action } }),
      });
      const { id, send } = await steps['confirm-outline'](kernel.as(owner()));
      expect((await stored(id)).run[0].host_attributes).toEqual({ action: 'start' });
      await send('k');
      expect((await stored(id)).run[0].host_attributes).toEqual({ action: 'confirm-outline' });
    });
  });

  describe('the limits a host gives an owner', () => {
    /** How many of `count` starts at once were let through; the others hit the limit. */
    async function started(client: RuntimeClient, count: number) {
      const answers = await Promise.allSettled(
        Array.from({ length: count }, (_, n) =>
          client.startGeneration({ idempotencyKey: `s${n}`, body }),
        ),
      );
      for (const answer of answers) {
        if (answer.status === 'rejected') {
          expect(answer.reason).toMatchObject({ status: 429, code: 'ACTIVE_RUN_LIMIT' });
        }
      }
      return answers.filter(({ status }) => status === 'fulfilled').length;
    }

    beforeEach(() => vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '2'));

    it('hold for that owner, for simultaneous starts too, and nobody else', async () => {
      const [three, unlimited, other] = [owner(), owner(), owner()];
      const limits: Record<string, number | null> = { [three]: 3, [unlimited]: null };
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async ({ ownerId }) => ({
          allow: true,
          ...(ownerId in limits && { limits: { maxActive: limits[ownerId] } }),
        }),
      });
      expect(await started(kernel.as(three), 5)).toBe(3);
      expect(await started(kernel.as(unlimited), 5)).toBe(5);
      expect(await started(kernel.as(other), 5)).toBe(2);
    });

    it('hold for a confirmation', async () => {
      const client = kernel.as(owner());
      const id = await waiting(client);
      let maxActive = 3;
      resetGenerationRunHooksForTests();
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async () => ({ allow: true, limits: { maxActive } }),
      });
      expect(await started(client, 3)).toBe(3);
      const confirm = () =>
        client.confirmGenerationOutline({
          id,
          idempotencyKey: 'confirm',
          body: { outlineRevision: 1 },
        });
      expect(await refusal(confirm())).toMatchObject({ status: 429, code: 'ACTIVE_RUN_LIMIT' });
      maxActive = 4;
      expect((await confirm()).duplicate).toBe(false);
    });

    it('hold for the courses that wait for their outline', async () => {
      const client = kernel.as(owner());
      await waiting(client);
      let maxWaiting = 1;
      resetGenerationRunHooksForTests();
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async () => ({ allow: true, limits: { maxWaiting } }),
      });
      const next = () => client.startGeneration({ idempotencyKey: 'next', body });
      expect((await refusal(next())).status).toBe(429);
      maxWaiting = 2;
      expect((await next()).duplicate).toBe(false);
    });
  });

  it('answers another owner’s generation exactly as an unknown one, everywhere', async () => {
    const foreign = await waiting(kernel.as(owner()));
    const other = owner();
    const answers = async (id: string) => {
      const command = (action: string, content: unknown) =>
        kernel.fetch(other, `/v1/generations/${id}/${action}`, {
          method: 'POST',
          headers: { 'idempotency-key': 'k' },
          body: JSON.stringify(content),
        });
      const responses = [
        await kernel.fetch(other, `/v1/generations/${id}/snapshot`),
        await kernel.fetch(other, `/v1/generations/${id}/events`),
        await command('confirm-outline', { outlineRevision: 1 }),
        await command('hold-outline', {}),
        await command('retry', {}),
        await command('cancel', {}),
      ];
      return Promise.all(
        responses.map(async (response) => [response.status, await response.json()]),
      );
    };
    const unknown = await answers(UNKNOWN);
    expect(unknown).toEqual(
      Array.from({ length: 6 }, () => [
        404,
        { error: { code: 'NOT_FOUND', message: 'Not found' } },
      ]),
    );
    expect(await answers(foreign)).toEqual(unknown);
    expect(openRunStreamsOf(other)).toBe(0);
  });

  describe('events', () => {
    it('sends the backlog, caught_up, then live events, and resumes with nothing lost or repeated', async () => {
      const client = kernel.as(owner());
      const id = await waiting(client);
      const stored = await readGenerationRunEvents(id, 0);

      const cutAt = 3;
      const before = await framesUntil<GenerationStreamFrame>(
        await client.streamGenerationEvents({ id }),
        (frame) => isEvent(frame) && frame.seq === cutAt,
      );
      expect(before.every((frame) => isEvent(frame) && frame.phase === 'backlog')).toBe(true);
      // What happens while the client is away.
      await client.confirmGenerationOutline({
        id,
        idempotencyKey: 'confirm',
        body: { outlineRevision: 1 },
      });
      const resumed = await client.streamGenerationEvents({ id, afterSeq: cutAt });
      const rest = framesUntil<GenerationStreamFrame>(
        resumed,
        (frame) => isEvent(frame) && frame.type === 'state' && frame.data.state === 'completed',
      );
      await vi.waitFor(
        () =>
          expect(hasAgentEventWakeupSubscriber({ kind: 'generation-run', runId: id })).toBe(true),
        UNTIL,
      );
      expect(await drive(id)).toBe('completed');
      const after = await rest;

      const events = [...before, ...after].filter(isEvent);
      expect(events.map((event) => event.seq)).toEqual(
        (await readGenerationRunEvents(id, 0)).map((event) => event.seq),
      );
      expect(events.slice(0, stored.length)).toEqual(
        stored.map(({ runId, ...event }) => ({ ...event, generationId: runId, phase: 'backlog' })),
      );
      const boundary = after.findIndex(caughtUp);
      expect(after[boundary]).toEqual({
        type: 'caught_up',
        from: cutAt,
        seq: stored.length + 2,
      });
      expect(after.slice(0, boundary).every((f) => isEvent(f) && f.phase === 'backlog')).toBe(true);
      expect(after.slice(boundary + 1).every((f) => isEvent(f) && f.phase === 'live')).toBe(true);
      for (const frame of [...before, ...after]) {
        expect(Value.Check(FrameSchema, frame)).toBe(true);
      }
    });

    it('takes Last-Event-ID over afterSeq, and frames carry it', async () => {
      const id = owner();
      const run = await waiting(kernel.as(id));
      const response = await kernel.fetch(id, `/v1/generations/${run}/events?afterSeq=1`, {
        headers: { 'last-event-id': '4' },
      });
      expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
      const reader = response.body!.getReader();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toMatch(/^id: 5\nevent: \w+\ndata: \{/);
      await reader.cancel();
      for (const cursor of ['-1', 'x', '1.5']) {
        const refused = await kernel.fetch(id, `/v1/generations/${run}/events?afterSeq=${cursor}`);
        expect(refused.status).toBe(400);
      }
    });

    it('sends resync, naming this runtime’s snapshot, to a cursor behind compacted events', async () => {
      const client = kernel.as(owner());
      const { resource } = await client.startGeneration({
        idempotencyKey: 'start',
        body: { ...body, outlineReview: 'auto' },
      });
      const { id } = resource;
      expect(await drive(id)).toBe('completed');
      await compactFinishedGenerationRuns(0);
      const { seq } = await client.getGenerationSnapshot({ id });
      const frames = await framesUntil<GenerationStreamFrame>(
        await client.streamGenerationEvents({ id, afterSeq: 2 }),
        caughtUp,
      );
      expect(frames[0]).toEqual({
        type: 'resync',
        reason: 'compacted',
        from: 2,
        oldestSeq: seq - 1,
        snapshot: `/v1/generations/${id}/snapshot`,
      });
      expect(frames.slice(1).map((frame) => frame.type)).toEqual([
        'completed',
        'state',
        'caught_up',
      ]);
    });

    it('caps the streams of an owner and frees a slot when a client disconnects', async () => {
      vi.stubEnv('OPENMAIC_GENERATION_RUN_STREAMS_PER_OWNER', '1');
      const id = owner();
      const client = kernel.as(id);
      const run = await waiting(client);
      const leave = new AbortController();
      const open = await client.streamGenerationEvents({ id: run }, { signal: leave.signal });
      const refused = await kernel.fetch(id, `/v1/generations/${run}/events`);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('5');
      expect((await refused.json()).error.code).toBe('TOO_MANY_STREAMS');

      leave.abort();
      await expect(open.text()).rejects.toThrow();
      const route = { kind: 'generation-run', runId: run } as const;
      await vi.waitFor(() => {
        expect(openRunStreamsOf(id)).toBe(0);
        expect(hasAgentEventWakeupSubscriber(route)).toBe(false);
      }, UNTIL);
      const again = await client.streamGenerationEvents({ id: run });
      expect(await framesUntil(again, caughtUp)).not.toHaveLength(0);
    });
  });
});
