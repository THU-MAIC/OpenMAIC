import { expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import {
  CheckpointAttemptError,
  checkpointBusy,
  checkpointFailure,
  checkpointStep,
} from '@/lib/server/sandbox/checkpoint-errors';
import { checkpointChunks } from '@/lib/server/sandbox/checkpoint-storage';
import { SandboxError, sandboxConflict, sandboxInvalid } from '@/lib/sandbox/errors';

it('retains the failed stage and a safe actionable category without raw errors', async () => {
  const error = await checkpointStep('snapshot', async () => {
    throw sandboxInvalid('PRIVATE CONTENT', 'PBL_SOURCE_SIZE');
  }).catch((error) => error);
  expect(checkpointFailure(error)).toEqual({ reason: 'source-limit', retryable: false });
  expect(error.stage).toBe('snapshot');
  expect(JSON.stringify(error)).not.toContain('PRIVATE');
  expect(checkpointFailure(new Error('PRIVATE URL'))).toEqual({
    reason: 'unavailable',
    retryable: true,
  });
});

it('keeps a busy writer outside the archive-failure policy', async () => {
  const busy = sandboxConflict('Running command', 'WORKSPACE_COMMAND_ACTIVE');
  await expect(
    checkpointStep('snapshot', async () => {
      throw busy;
    }),
  ).rejects.toBe(busy);
});

it.each([
  ['local admission', new SandboxError('SANDBOX_BUSY', 429, 'PRIVATE'), true, 'unavailable'],
  ['wrong status', new SandboxError('SANDBOX_BUSY', 409, 'PRIVATE'), false, 'unavailable'],
  ['sandbox quota', new SandboxError('SANDBOX_LIMIT', 429, 'PRIVATE'), false, 'unavailable'],
  ['ordinary conflict', sandboxConflict('PRIVATE'), false, 'unavailable'],
  [
    'provider rate limit',
    Object.assign(new Error('PRIVATE'), { status: 429 }),
    false,
    'unavailable',
  ],
  ['untyped lookalike', { code: 'SANDBOX_BUSY', status: 429 }, false, 'unavailable'],
  [
    'storage quota',
    new SandboxError('SANDBOX_STORAGE_LIMIT', 429, 'PRIVATE'),
    false,
    'storage-quota',
  ],
] as const)(
  'classifies %s before and after a checkpoint step',
  async (_label, cause, busy, reason) => {
    expect(checkpointBusy(cause)).toBe(busy);
    const error = await checkpointStep('snapshot', async () => {
      throw cause;
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(CheckpointAttemptError);
    expect(error).toMatchObject({ stage: 'snapshot', failure: { reason } });
    expect(checkpointBusy(error)).toBe(busy);
    expect(JSON.stringify(error)).not.toContain('PRIVATE');
  },
);

it('stops consuming a stuck export when its deadline aborts', async () => {
  const controller = new AbortController();
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
  };
  const next = checkpointChunks(source, 1024, controller.signal).next();
  const rejected = expect(next).rejects.toThrow('deadline');
  controller.abort(new DOMException('deadline', 'TimeoutError'));
  await rejected;
});
