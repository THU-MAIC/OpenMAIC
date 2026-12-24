import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAgentSessionStore: vi.fn(),
  generateConversationTitle: vi.fn(),
  logError: vi.fn(),
  claimAutomaticSessionTitle: vi.fn(),
  setAutomaticSessionTitle: vi.fn(),
}));

vi.mock('@/lib/persistence/owner-merges', () => ({
  canonicalizeStoredOwner: async (ownerId: string) => `current-${ownerId}`,
}));
vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: mocks.getAgentSessionStore,
}));
vi.mock('@/lib/server/agent-runtime/conversation-title-generator', () => ({
  CONVERSATION_TITLE_TIMEOUT_MS: 10_000,
  generateConversationTitle: mocks.generateConversationTitle,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: mocks.logError }),
}));

import {
  recoverConversationTitle,
  scheduleConversationTitle,
} from '@/lib/server/agent-runtime/conversation-title-task';
import {
  configureGenerationRunHooks,
  resetGenerationRunHooksForTests,
} from '@/lib/server/generation-run-hooks/registry';

/** Let every already-resolvable step of the detached task run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetGenerationRunHooksForTests();
  mocks.getAgentSessionStore.mockResolvedValue({
    claimAutomaticSessionTitle: mocks.claimAutomaticSessionTitle,
    setAutomaticSessionTitle: mocks.setAutomaticSessionTitle,
  });
  mocks.claimAutomaticSessionTitle.mockResolvedValue('Durable first user message');
  mocks.generateConversationTitle.mockResolvedValue('Generated title');
  mocks.setAutomaticSessionTitle.mockResolvedValue({ id: 'session-1', title: 'Generated title' });
});

describe('conversation title task', () => {
  it('starts in this process, claims durable text before generating and guarded-committing', async () => {
    const order: string[] = [];
    mocks.getAgentSessionStore.mockImplementation(async () => {
      order.push('store');
      return {
        claimAutomaticSessionTitle: async (sessionId: string, ownerId: string) => {
          order.push(`claim:${sessionId}:${ownerId}`);
          return 'Durable text from storage';
        },
        setAutomaticSessionTitle: async (sessionId: string, ownerId: string, title: string) => {
          order.push(`commit:${sessionId}:${ownerId}:${title}`);
          return { id: sessionId, title };
        },
      };
    });
    mocks.generateConversationTitle.mockImplementation(async (text: string) => {
      order.push(`generate:${text}`);
      return 'Stored-text title';
    });

    scheduleConversationTitle('session-7', 'owner-9');

    await settle();
    expect(order).toEqual([
      'store',
      'claim:session-7:owner-9',
      'generate:Durable text from storage',
      'store',
      'commit:session-7:owner-9:Stored-text title',
    ]);
  });

  it('stops normally when no durable text can be claimed', async () => {
    mocks.claimAutomaticSessionTitle.mockResolvedValue(null);

    scheduleConversationTitle('session-1', 'owner-1');
    await settle();

    expect(mocks.generateConversationTitle).not.toHaveBeenCalled();
    expect(mocks.setAutomaticSessionTitle).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it('leaves the claimed automatic-null state unchanged when generation returns no title', async () => {
    mocks.generateConversationTitle.mockResolvedValue(null);

    scheduleConversationTitle('session-1', 'owner-1');
    await settle();

    expect(mocks.setAutomaticSessionTitle).not.toHaveBeenCalled();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it('treats a refused guarded commit as a normal no-op', async () => {
    mocks.setAutomaticSessionTitle.mockResolvedValue(null);

    scheduleConversationTitle('session-1', 'owner-1');
    await settle();

    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it.each([
    [
      'store reload',
      () => mocks.getAgentSessionStore.mockRejectedValue(new Error('store unavailable')),
      () => expect(mocks.claimAutomaticSessionTitle).not.toHaveBeenCalled(),
    ],
    [
      'durable claim',
      () => mocks.claimAutomaticSessionTitle.mockRejectedValue(new Error('claim failed')),
      () => expect(mocks.generateConversationTitle).not.toHaveBeenCalled(),
    ],
    [
      'generation',
      () => mocks.generateConversationTitle.mockRejectedValue(new Error('model failed')),
      () => expect(mocks.setAutomaticSessionTitle).not.toHaveBeenCalled(),
    ],
    [
      'guarded commit',
      () => mocks.setAutomaticSessionTitle.mockRejectedValue(new Error('commit failed')),
      () => expect(mocks.setAutomaticSessionTitle).toHaveBeenCalledOnce(),
    ],
  ])(
    'catches and logs a %s failure without an unhandled rejection',
    async (_label, fail, check) => {
      fail();

      scheduleConversationTitle('session-1', 'owner-1');
      await settle();

      check();
      expect(mocks.logError).toHaveBeenCalledOnce();
    },
  );
});

describe('the title request inside the host’s wrapExecution', () => {
  afterEach(() => resetGenerationRunHooksForTests());

  it('says which conversation it names and for whom', async () => {
    const contexts: unknown[] = [];
    configureGenerationRunHooks({
      name: 'test-host',
      wrapExecution: async (context, execute) => {
        expect(mocks.generateConversationTitle).not.toHaveBeenCalled();
        contexts.push(context);
        return execute();
      },
    });

    scheduleConversationTitle('session-1', 'owner-1');
    await settle();

    expect(contexts).toEqual([
      {
        kind: 'session-title',
        sessionId: 'session-1',
        ownerId: 'owner-1',
        currentOwnerId: 'current-owner-1',
      },
    ]);
    expect(mocks.setAutomaticSessionTitle).toHaveBeenCalledWith(
      'session-1',
      'owner-1',
      'Generated title',
    );
  });

  it('makes no model request the host refuses, and asks again on the next run', async () => {
    let refuse = true;
    configureGenerationRunHooks({
      name: 'test-host',
      wrapExecution: async (_context, execute) => {
        if (refuse) throw new Error('no credit');
        return execute();
      },
    });

    scheduleConversationTitle('session-1', 'owner-1');
    await settle();
    expect(mocks.generateConversationTitle).not.toHaveBeenCalled();
    expect(mocks.setAutomaticSessionTitle).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledOnce();

    refuse = false;
    recoverConversationTitle('session-1', 'owner-1');
    await settle();
    expect(mocks.setAutomaticSessionTitle).toHaveBeenCalledOnce();
  });
});

describe('conversation title recovery', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('titles a session whose task never started without waiting', async () => {
    recoverConversationTitle('session-1', 'owner-1');
    await settle();

    expect(mocks.claimAutomaticSessionTitle).toHaveBeenCalledOnce();
    expect(mocks.setAutomaticSessionTitle).toHaveBeenCalledWith(
      'session-1',
      'owner-1',
      'Generated title',
    );
  });

  it('resumes a reserved title only once the first attempt must have ended', async () => {
    mocks.claimAutomaticSessionTitle.mockImplementation(
      async (_sessionId: string, _ownerId: string, options?: { resume?: boolean }) =>
        options?.resume ? 'Reserved text' : null,
    );

    recoverConversationTitle('session-1', 'owner-1');
    // A second claim within the wait shares the attempt.
    recoverConversationTitle('session-1', 'owner-1');
    await settle();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(mocks.generateConversationTitle).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(mocks.generateConversationTitle).toHaveBeenCalledOnce();
    expect(mocks.generateConversationTitle).toHaveBeenCalledWith('Reserved text', 'owner-1');
    expect(mocks.setAutomaticSessionTitle).toHaveBeenCalledOnce();
  });

  it('makes no model request when the title was written meanwhile', async () => {
    mocks.claimAutomaticSessionTitle.mockResolvedValue(null);

    recoverConversationTitle('session-1', 'owner-1');
    await settle();
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();

    expect(mocks.claimAutomaticSessionTitle).toHaveBeenCalledTimes(2);
    expect(mocks.generateConversationTitle).not.toHaveBeenCalled();
  });
});
