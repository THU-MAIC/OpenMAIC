import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  roles: vi.fn(),
  view: vi.fn(),
  work: vi.fn(),
  subscriptions: new Map<string, () => void>(),
}));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  subscribeAgentEventWakeup: (_route: { sessionId: string }, wake: () => void) => {
    mocks.subscriptions.set(_route.sessionId, wake);
    return () => mocks.subscriptions.delete(_route.sessionId);
  },
}));
vi.mock('@/lib/server/pbl-v3/store', () => ({
  LearningStore: { open: async () => ({ get: mocks.get, roles: mocks.roles }) },
}));
vi.mock('@/lib/server/pbl-v3/runtime', () => ({ learningView: mocks.view }));
vi.mock('@/lib/server/pbl-v3/workbench', () => ({ workbenchView: mocks.work }));
import { takeStreamSlot } from '@/runtime/handlers/stream-slot';
import { sendSse } from '@/runtime/server/sse';
import { learningEventResponse, learningFrames } from '@/lib/server/pbl-v3/event-stream';
import { readLearningStream, LEARNING_STREAM_IDLE_MS } from '@/lib/pbl/v3/event-stream';
import { openRunStreamsOf } from '@/lib/server/generation/run/sse';
import { SandboxError } from '@/lib/sandbox/errors';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
const principal = { ownerId: 'stream-learner' } as OwnerPrincipal;
const row = { revision: 1, environment_id: 'env', evaluation: null as object | null };
const view = {
  id: 'study',
  revision: 1,
  environmentId: 'env',
  environment: { ready: true },
  files: ['PLAN.md'],
  state: { status: 'learning' },
  actions: ['edit'],
  busy: false,
  activitySequence: 1,
};
const work = { revision: 1, environmentId: 'env', commands: [], canEdit: false };
const streams: ReadableStreamDefaultReader<Uint8Array>[] = [];
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
async function attach() {
  const response = await learningEventResponse(principal, 'study', new AbortController().signal);
  const reader = response.body!.getReader();
  streams.push(reader);
  return { response, reader };
}
async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  return new TextDecoder().decode((await reader.read()).value);
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.subscriptions.clear();
  row.revision = 1;
  row.evaluation = null;
  mocks.get.mockResolvedValue(row);
  mocks.roles.mockResolvedValue([{ session_id: 'role-one' }]);
  mocks.view.mockResolvedValue(view);
  mocks.work.mockResolvedValue(work);
});
afterEach(async () => {
  for (const reader of streams.splice(0)) await reader.cancel();
  await settle();
  expect(mocks.subscriptions.size).toBe(0);
  expect(openRunStreamsOf(principal.ownerId)).toBe(0);
  vi.useRealTimers();
});
describe('V3 learning SSE projection', () => {
  it('refuses an unowned study before opening any stream or reading its roles', async () => {
    mocks.get.mockRejectedValueOnce(new SandboxError('PBL_NOT_FOUND', 404, 'Unavailable'));
    await expect(attach()).rejects.toMatchObject({ status: 404 });
    expect(mocks.roles).not.toHaveBeenCalled();
    expect(mocks.subscriptions.size).toBe(0);
  });
  it('sends a passive replacement on attach, then pushes role events without re-observing the provider', async () => {
    const { response, reader } = await attach();
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(await frame(reader)).toContain('"activitySequence":1');
    expect(mocks.view).toHaveBeenLastCalledWith(principal, 'study', {
      passive: true,
      checkHealth: true,
    });
    mocks.view.mockResolvedValue({ ...view, activitySequence: 2 });
    mocks.subscriptions.get('role-one')!();
    await settle();
    expect(await frame(reader)).toContain('"activitySequence":2');
    expect(mocks.view).toHaveBeenLastCalledWith(principal, 'study', {
      passive: true,
      checkHealth: false,
      observation: view,
    });
    expect(mocks.work).toHaveBeenCalledTimes(1);
    expect(mocks.work).toHaveBeenLastCalledWith(principal, 'study', { passive: true });
  });
  it('refreshes the workspace epoch after a study notification even when learning revision is unchanged', async () => {
    const { reader } = await attach();
    await frame(reader);
    mocks.work.mockResolvedValue({ ...work, epoch: 7 });
    mocks.subscriptions.get('study')!();
    await settle();
    expect(await frame(reader)).toContain('"epoch":7');
    expect(mocks.work).toHaveBeenCalledTimes(2);
  });
  it('discards a slow workbench observation superseded by a stop at the same revision', async () => {
    const { reader } = await attach();
    await frame(reader);
    const slow = Promise.withResolvers<typeof work>();
    mocks.work.mockReturnValueOnce(slow.promise);
    mocks.subscriptions.get('study')!();
    await settle();
    mocks.work.mockResolvedValue({ ...work, applicationRuntime: { blockedBy: 'command' } });
    mocks.subscriptions.get('study')!();
    slow.resolve({ ...work, canEdit: true });
    await settle();
    expect(await frame(reader)).toContain('"blockedBy":"command"');
  });
  it('confirms an uncertain live preview with fresh health and workspace observations', async () => {
    const { reader } = await attach();
    await frame(reader);
    const unknown = {
      ...view,
      activitySequence: 2,
      application: { title: 'Project' },
      environment: { state: 'unknown', ready: false },
    };
    mocks.view.mockResolvedValueOnce(unknown).mockResolvedValueOnce({
      ...unknown,
      environment: { state: 'running', ready: true },
    });
    mocks.work.mockResolvedValue({ ...work, epoch: 8 });
    mocks.subscriptions.get('study')!();
    await settle();
    const recovered = await frame(reader);
    expect(recovered).toContain('"ready":true');
    expect(recovered).toContain('"epoch":8');
    expect(mocks.view).toHaveBeenLastCalledWith(principal, 'study', {
      passive: true,
      checkHealth: true,
    });
    mocks.view.mockResolvedValue(unknown);
    mocks.subscriptions.get('study')!();
    await settle();
    expect(await frame(reader)).toContain('"workbench":null');
    expect(mocks.view).toHaveBeenCalledTimes(5);
    expect(mocks.work).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['destroyed', 'env', false],
    ['paused', 'env', false],
    ['unknown', 'replacement', false],
    ['unknown', 'env', true],
  ] as const)(
    'publishes %s in %s (releasing %s) immediately',
    async (state, environmentId, releasing) => {
      const { reader } = await attach();
      await frame(reader);
      mocks.view.mockResolvedValue({
        ...view,
        environmentId,
        application: { title: 'Project' },
        environment: { state, ready: false, releasing },
      });
      mocks.subscriptions.get('study')!();
      await settle();
      expect(await frame(reader)).toContain('"workbench":null');
      expect(mocks.view).toHaveBeenCalledTimes(2);
      expect(mocks.work).toHaveBeenCalledTimes(1);
    },
  );
  it('does not confirm an initially unready application or a committed release', async () => {
    const unknown = {
      ...view,
      application: { title: 'Project' },
      environment: { state: 'unknown', ready: false },
    };
    mocks.view.mockResolvedValueOnce(unknown);
    const { reader } = await attach();
    expect(await frame(reader)).toContain('"workbench":null');
    expect(mocks.view).toHaveBeenCalledTimes(1);
    mocks.subscriptions.get('study')!();
    await settle();
    expect(await frame(reader)).toContain('"ready":true');
    mocks.get.mockResolvedValue({ ...row, archive_discard: { environmentId: 'env' } });
    mocks.view.mockResolvedValue(unknown);
    mocks.subscriptions.get('study')!();
    await settle();
    expect(await frame(reader)).toContain('"workbench":null');
    expect(mocks.view).toHaveBeenCalledTimes(3);
    expect(mocks.work).toHaveBeenCalledTimes(1);
  });
  it('subscribes to a newly created role before reading its opening', async () => {
    const { reader } = await attach();
    await frame(reader);
    row.revision = 2;
    mocks.roles.mockResolvedValue([{ session_id: 'role-two' }]);
    mocks.view.mockResolvedValue({ ...view, revision: 2, needsOpening: true });
    mocks.subscriptions.get('study')!();
    await settle();
    expect(mocks.subscriptions.has('role-two')).toBe(true);
    expect(mocks.subscriptions.has('role-one')).toBe(false);
    expect(await frame(reader)).toContain('"needsOpening":true');
  });
  it('shortens idle observation when a test starts and pushes completion without another notification', async () => {
    const { reader } = await attach();
    await frame(reader);
    row.revision = 2;
    row.evaluation = { id: 'test' };
    mocks.view.mockResolvedValue({ ...view, revision: 2, evaluation: { state: 'running' } });
    mocks.subscriptions.get('study')!();
    await settle();
    await frame(reader);
    mocks.view.mockResolvedValue({ ...view, revision: 2, evaluation: { state: 'exited' } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await frame(reader)).toContain('"state":"exited"');
  });
  it.each([
    [{ testedVersion: 'unavailable' }, { testedVersion: 'current', actions: ['next'] }],
    [{ testedVersion: 'unavailable' }, { testedVersion: 'changed', actions: ['evaluate'] }],
    [{ planApprovalHash: null }, { planApprovalHash: 'verified-plan', actions: ['next'] }],
  ])(
    'rechecks an inconclusive saved version without another notification: %j',
    async (missing, verified) => {
      mocks.view.mockResolvedValue({ ...view, ...missing, actions: [] });
      const { reader } = await attach();
      expect(await frame(reader)).toContain('"actions":[]');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.view).toHaveBeenCalledTimes(2);
      expect(mocks.view).toHaveBeenLastCalledWith(principal, 'study', {
        passive: true,
        checkHealth: false,
      });
      mocks.view.mockResolvedValue({ ...view, ...verified });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.view).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await frame(reader)).toContain(JSON.stringify(verified.actions));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.view).toHaveBeenCalledTimes(3);
    },
  );
  it('repairs a missed notification on idle reconciliation and stops on disconnect', async () => {
    const { reader } = await attach();
    await frame(reader);
    mocks.view.mockResolvedValue({ ...view, activitySequence: 5 });
    await vi.advanceTimersByTimeAsync(25_000);
    // A heartbeat can precede the replacement snapshot.
    let text = await frame(reader);
    if (!text.includes('event: learning')) text += await frame(reader);
    expect(text).toContain('"activitySequence":5');
    await reader.cancel();
    streams.pop();
    const calls = mocks.view.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.view).toHaveBeenCalledTimes(calls);
  });
  it('rechecks saved bytes when write confirmation arrives during a slow pre-write observation', async () => {
    const { reader } = await attach();
    await frame(reader);
    let finish!: (value: typeof view) => void;
    mocks.view.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mocks.subscriptions.get('study')!(); // Pre-write invalidation.
    await settle();
    mocks.subscriptions.get('study')!(); // The same study revision confirms the saved file.
    mocks.view.mockResolvedValue({ ...view, testedVersion: 'changed' });
    finish({ ...view, activitySequence: 3 });
    await settle();
    expect(mocks.view).toHaveBeenLastCalledWith(principal, 'study', {
      passive: true,
      checkHealth: true,
    });
    expect(await frame(reader)).toContain('"testedVersion":"changed"');
  });
  it('serializes wakeups while a read is slow and releases subscriptions on abort', async () => {
    const controller = new AbortController();
    const response = await learningEventResponse(principal, 'study', controller.signal);
    const reader = response.body!.getReader();
    streams.push(reader);
    await frame(reader);
    let finish!: (value: typeof view) => void;
    mocks.view.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mocks.subscriptions.get('role-one')!();
    await settle();
    for (let i = 0; i < 50; i++) mocks.subscriptions.get('role-one')!();
    await settle();
    expect(mocks.view).toHaveBeenCalledTimes(2);
    finish({ ...view, activitySequence: 3 });
    await settle();
    expect(mocks.view).toHaveBeenCalledTimes(3);
    controller.abort();
    await settle();
    expect(mocks.subscriptions.size).toBe(0);
  });
  it('ends with sanitized recovery feedback after a projection failure', async () => {
    const { reader } = await attach();
    await frame(reader);
    mocks.view.mockRejectedValueOnce(new Error('secret provider endpoint'));
    mocks.subscriptions.get('role-one')!();
    await settle();
    const text = await frame(reader);
    expect(text).toContain('event: retry');
    expect(text).not.toContain('secret');
    expect((await reader.read()).done).toBe(true);
  });
  it('confirms successful unchanged observations without resending the full transcript', async () => {
    const { reader } = await attach();
    expect(await frame(reader)).toContain('event: learning');
    await vi.advanceTimersByTimeAsync(25_000);
    let text = await frame(reader);
    if (!text.includes('event: observed')) text += await frame(reader);
    expect(text).toContain('event: observed\ndata: {"id":"study"}');
    expect(text).not.toContain('event: learning');
    expect(mocks.view).toHaveBeenCalledTimes(2);
    expect(mocks.view).toHaveBeenLastCalledWith(
      principal,
      'study',
      expect.objectContaining({ passive: true }),
    );
  });
  it('does not confirm a hung observation merely because the transport still emits pings', async () => {
    const { reader } = await attach();
    await frame(reader);
    let finish!: (value: typeof view) => void;
    mocks.view.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mocks.subscriptions.get('role-one')!();
    await settle();
    await vi.advanceTimersByTimeAsync(100_000);
    for (let i = 0; i < 4; i++) expect(await frame(reader)).toBe(': ping\n\n');
    expect(mocks.view).toHaveBeenCalledTimes(2);
    await reader.cancel();
    streams.pop();
    const calls = mocks.work.mock.calls.length;
    finish(view);
    await settle();
    expect(mocks.work).toHaveBeenCalledTimes(calls);
  });
  it('replaces stale busy state on a fresh connection even when the prior stream was lost', async () => {
    mocks.view.mockResolvedValue({ ...view, busy: true, roleRun: { status: 'running' } });
    const first = await attach();
    expect(await frame(first.reader)).toContain('"status":"running"');
    await first.reader.cancel();
    streams.pop();
    mocks.view.mockResolvedValue({
      ...view,
      busy: false,
      roleRun: { status: 'failed', canRetry: true },
    });
    const second = await attach();
    const text = await frame(second.reader);
    expect(text).toContain('"status":"failed"');
    expect(text).toContain('"canRetry":true');
    expect(mocks.view).toHaveBeenLastCalledWith(principal, 'study', {
      passive: true,
      checkHealth: true,
    });
  });
  it('recovers a pinging but hung projection through the real client and reads the durable result on reconnect', async () => {
    // The browser consumes Runtime snapshots. The other tests above exercise the
    // original Next stream, whose 'learning' events use a different wire format.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, { signal }) => {
        const refusal = takeStreamSlot({ caller: { principal, channel: 'service' }, signal });
        if (refusal) return Response.json({ error: refusal.error }, { status: refusal.status });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const res = {
              writeHead: () => res,
              flushHeaders: () => {},
              write: (chunk: string) => {
                if (!signal.aborted) controller.enqueue(new TextEncoder().encode(chunk));
                return true;
              },
              end: () => {
                if (!signal.aborted) controller.close();
              },
            } as unknown as ServerResponse;
            void sendSse(res, learningFrames(principal, 'study', signal), signal);
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }),
    );
    let finish!: (value: typeof view) => void;
    const receive = vi.fn();
    mocks.view.mockResolvedValueOnce({ ...view, needsOpening: true });
    const first = readLearningStream('study', new AbortController().signal, receive).catch(
      (error) => error,
    );
    await settle();
    expect(receive).toHaveBeenCalledOnce();
    expect(receive.mock.calls[0][0].view.actions).toEqual(['edit', 'begin']);
    mocks.view.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mocks.subscriptions.get('role-one')!();
    await settle();
    try {
      await vi.advanceTimersByTimeAsync(LEARNING_STREAM_IDLE_MS);
      expect(await first).toMatchObject({ status: 408 });
      expect(openRunStreamsOf(principal.ownerId)).toBe(0);
      expect(mocks.subscriptions.size).toBe(0);
      const terminal = { ...view, roleRun: { status: 'succeeded' } };
      mocks.view.mockResolvedValue(terminal);
      const controller = new AbortController();
      const next = readLearningStream('study', controller.signal, (snapshot) => {
        receive(snapshot);
        controller.abort();
      }).catch(() => {});
      await settle();
      await next;
      expect(receive).toHaveBeenLastCalledWith({ view: terminal, workbench: work });
    } finally {
      finish?.(view);
      vi.unstubAllGlobals();
      await settle();
    }
  });
});

it('pushes a changed board during a running turn without a revision or activitySequence change', async () => {
  const { reader } = await attach();
  await frame(reader);
  mocks.view.mockResolvedValue({
    ...view,
    busy: true,
    explainBoard: { whiteboard: { id: 'board', elements: [] }, lastSeq: 0 },
  });
  mocks.subscriptions.get('study')!();
  await settle();
  const update = await frame(reader);
  expect(update).toContain(
    '"explainBoard":{"whiteboard":{"id":"board","elements":[]},"lastSeq":0}',
  );
  expect(update).toContain('"activitySequence":1');
  expect(update).toContain('"busy":true');
});
