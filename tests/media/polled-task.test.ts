import { afterEach, describe, expect, it, vi } from 'vitest';

import { runPolledTask } from '@/lib/media/polled-task';

describe('runPolledTask', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns an immediately completed submission without waiting or polling', async () => {
    vi.useFakeTimers();
    const submit = vi.fn().mockResolvedValue({ status: 'done', result: 'video-url' });
    const poll = vi.fn();

    const result = await runPolledTask({
      submit,
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
    });

    expect(result).toBe('video-url');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(poll).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an immediately failed submission without waiting or polling', async () => {
    vi.useFakeTimers();
    const submit = vi.fn().mockResolvedValue({ status: 'failed', message: 'submit failed' });
    const poll = vi.fn();

    await expect(
      runPolledTask({
        submit,
        poll,
        intervalMs: 1_000,
        maxAttempts: 3,
        label: 'Test task',
      }),
    ).rejects.toThrow('submit failed');

    expect(submit).toHaveBeenCalledTimes(1);
    expect(poll).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits before each poll and passes the submitted task id until completion', async () => {
    vi.useFakeTimers();
    const submit = vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' });
    const poll = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending', detail: 'queued' })
      .mockResolvedValueOnce({ status: 'done', result: 'video-url' });

    const promise = runPolledTask({
      submit,
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(poll).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenNthCalledWith(1, 'task-123');

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(promise).resolves.toBe('video-url');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenNthCalledWith(2, 'task-123');
  });

  it('rejects a terminal poll failure without scheduling another attempt', async () => {
    vi.useFakeTimers();
    const poll = vi.fn().mockResolvedValue({ status: 'failed', message: 'provider failed' });
    const promise = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
    });
    const rejection = expect(promise).rejects.toThrow('provider failed');

    await vi.advanceTimersByTimeAsync(1_000);

    await rejection;
    expect(poll).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates submit and poll exceptions without wrapping them', async () => {
    const submitError = new TypeError('submit network error');
    await expect(
      runPolledTask({
        submit: vi.fn().mockRejectedValue(submitError),
        poll: vi.fn(),
        intervalMs: 0,
        maxAttempts: 1,
        label: 'Test task',
      }),
    ).rejects.toBe(submitError);

    const pollError = new SyntaxError('invalid poll response');
    await expect(
      runPolledTask({
        submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
        poll: vi.fn().mockRejectedValue(pollError),
        intervalMs: 0,
        maxAttempts: 1,
        label: 'Test task',
      }),
    ).rejects.toBe(pollError);
  });

  it.each([
    ['a failed task', new Error('the task failed')],
    ['a bug', new TypeError("Cannot read properties of undefined (reading 'status')")],
    [
      'a refused redirect',
      new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    ],
  ])('stops at %s', async (_case, failure) => {
    vi.useFakeTimers();
    const poll = vi.fn().mockRejectedValue(failure);
    const promise = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
    });
    const rejection = expect(promise).rejects.toBe(failure);

    await vi.advanceTimersByTimeAsync(3_000);

    await rejection;
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['at the last poll', 0, 3],
    ['when one poll outlasts the wait', 5_000, 1],
  ])('throws the last failure %s if every poll fails', async (_case, pollMs, polls) => {
    vi.useFakeTimers();
    const failures = [1, 2, 3].map(
      (n) => new TypeError('fetch failed', { cause: new Error(`socket hang up ${n}`) }),
    );
    const poll = vi.fn(async () => {
      const failure = failures[poll.mock.calls.length - 1];
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      throw failure;
    });
    const promise = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
    });
    const rejection = expect(promise).rejects.toBe(failures[polls - 1]);

    await vi.advanceTimersByTimeAsync(10_000);

    await rejection;
    expect(poll).toHaveBeenCalledTimes(polls);
  });

  it('counts the time that failed polls took, so that the wait does not grow', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const failSlowly = async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    };
    const poll = vi
      .fn()
      .mockImplementationOnce(failSlowly)
      .mockImplementationOnce(failSlowly)
      .mockResolvedValue({ status: 'pending' });
    const waited = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 1_000,
      maxAttempts: 10,
      label: 'Test task',
    }).catch(() => Date.now() - startedAt);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(await waited).toBe(10_000);
    expect(poll).toHaveBeenCalledTimes(4);
  });

  it('adds up the time of failed polls that each took less than an interval', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const poll = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    });
    const waited = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 1_000,
      maxAttempts: 10,
      label: 'Test task',
    }).catch(() => Date.now() - startedAt);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(await waited).toBe(10_000);
    expect(poll).toHaveBeenCalledTimes(8);
  });

  it('asks again near the end of the wait however slow the answers before were', async () => {
    vi.useFakeTimers();
    const poll = vi
      .fn()
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return { status: 'pending' };
      })
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('socket hang up') }))
      .mockResolvedValueOnce({ status: 'done', result: 'video-url' });
    const promise = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
    });
    const result = expect(promise).resolves.toBe('video-url');

    await vi.advanceTimersByTimeAsync(8_000);

    await result;
  });

  it('polls exactly maxAttempts times before using the default timeout message', async () => {
    vi.useFakeTimers();
    const poll = vi.fn().mockResolvedValue({ status: 'pending' });
    const promise = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 250,
      maxAttempts: 3,
      label: 'Test task',
    });
    const rejection = expect(promise).rejects.toThrow('Test task timed out after 3 polls');

    await vi.advanceTimersByTimeAsync(750);

    await rejection;
    expect(poll).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes the latest pending detail and timing data to a custom timeout formatter', async () => {
    vi.useFakeTimers();
    const formatTimeout = vi.fn(
      ({ lastPendingDetail }: { lastPendingDetail?: string }) =>
        `last status: ${lastPendingDetail}`,
    );
    const poll = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending', detail: 'Queued' })
      .mockResolvedValueOnce({ status: 'pending', detail: 'Processing' });
    const promise = runPolledTask({
      submit: vi.fn().mockResolvedValue({ status: 'submitted', taskId: 'task-123' }),
      poll,
      intervalMs: 500,
      maxAttempts: 2,
      label: 'Test task',
      formatTimeout,
    });
    const rejection = expect(promise).rejects.toThrow('last status: Processing');

    await vi.advanceTimersByTimeAsync(1_000);

    await rejection;
    expect(formatTimeout).toHaveBeenCalledWith({
      label: 'Test task',
      taskId: 'task-123',
      attempts: 2,
      intervalMs: 500,
      elapsedMs: 1_000,
      lastPendingDetail: 'Processing',
    });
  });

  it('tells the caller the task id once submitted, before the first wait', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const submit = vi.fn(async () => {
      order.push('submit');
      return { status: 'submitted' as const, taskId: 'task-1' };
    });
    const poll = vi.fn(async (taskId: string) => {
      order.push(`poll:${taskId}`);
      return { status: 'done' as const, result: 'video-url' };
    });
    const onSubmitted = vi.fn(async (taskId: string) => {
      order.push(`submitted:${taskId}`);
    });

    const pending = runPolledTask({
      submit,
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
      control: { onSubmitted },
    });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toBe('video-url');
    expect(order).toEqual(['submit', 'submitted:task-1', 'poll:task-1']);
  });

  it('resumes the wait on a task submitted earlier without submitting again', async () => {
    vi.useFakeTimers();
    const submit = vi.fn();
    const poll = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'done', result: 'video-url' });
    const onSubmitted = vi.fn();

    const pending = runPolledTask({
      submit,
      poll,
      intervalMs: 1_000,
      maxAttempts: 3,
      label: 'Test task',
      control: { resumeTaskId: 'task-9', onSubmitted },
    });
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(pending).resolves.toBe('video-url');
    expect(submit).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledWith('task-9');
  });

  it('refuses to resume a task without an id instead of submitting a new one', async () => {
    const submit = vi.fn();
    const poll = vi.fn();
    await expect(
      runPolledTask({
        submit,
        poll,
        intervalMs: 1_000,
        maxAttempts: 3,
        label: 'Test task',
        control: { resumeTaskId: ' ' },
      }),
    ).rejects.toThrow('Test task: cannot resume a task without an id');
    expect(submit).not.toHaveBeenCalled();
    expect(poll).not.toHaveBeenCalled();
  });
});
