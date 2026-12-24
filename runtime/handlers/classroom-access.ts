import { DocumentNotFoundError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/runtime/pg';

import { abortable } from '@/lib/server/agent-runtime/abortable';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/** How long one check may wait on the database and the host library. */
const CHECK_TIMEOUT_MS = 5_000;
/** Maximum age of a successful check on this stream. */
const RECHECK_MS = 5_000;

/** A check that could not answer; details stay private. */
export class ClassroomAccessError extends Error {
  constructor(readonly code: 'ACCESS_CHECK_FAILED' | 'ACCESS_CHECK_TIMEOUT') {
    super(
      code === 'ACCESS_CHECK_TIMEOUT'
        ? 'The course access check timed out'
        : 'The course access check failed',
    );
    this.name = 'ClassroomAccessError';
  }
}

/**
 * Whether `principal` may still read the course, for as long as a classroom
 * read lasts. `check` answers once: a refusal throws the
 * {@link DocumentNotFoundError} of `authorizeCourseRead`, a failure or a
 * timeout a {@link ClassroomAccessError}. Frames, idle checks and look-ahead
 * share the last success for at most `recheckMs`. On a refusal or a
 * failure the guard aborts the returned `signal`, drops what was read ahead and
 * throws. Pass that `signal` to `followFrames`, which would otherwise retry a
 * failed read for ever. The checks run outside any transaction.
 */
export function classroomAccess(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
  signal: AbortSignal,
  { timeoutMs = CHECK_TIMEOUT_MS, recheckMs = RECHECK_MS } = {},
) {
  const controller = new AbortController();
  const end = (reason?: unknown) => controller.abort(reason);
  const active = AbortSignal.any([signal, controller.signal]);

  let validUntil = 0;
  let pending: Promise<void> | undefined;

  const check = async (): Promise<void> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      await abortable(
        authorizeCourseRead(db, principal, courseId),
        AbortSignal.any([timeout, active]),
      );
      validUntil = performance.now() + recheckMs;
    } catch (error) {
      if (error instanceof DocumentNotFoundError || error instanceof ClassroomAccessError) {
        throw error;
      }
      if (timeout.aborted) throw new ClassroomAccessError('ACCESS_CHECK_TIMEOUT');
      throw new ClassroomAccessError('ACCESS_CHECK_FAILED');
    }
  };

  // Opening and snapshot checks always go directly through check().
  async function checkStream() {
    if (active.aborted || performance.now() < validUntil) return;
    await (pending ??= check().finally(() => (pending = undefined)));
  }

  async function* guard<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
    const frames = source[Symbol.asyncIterator]();
    let failure: unknown;
    const fail = (error: unknown) => {
      failure ??= error;
      end(error);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      if (active.aborted) return;
      timer = setTimeout(
        () => void checkStream().then(schedule, fail),
        Math.max(0, Math.ceil(validUntil - performance.now())),
      );
    }
    schedule();
    try {
      while (!active.aborted) {
        const next = await abortable(frames.next(), active);
        if (next.done) break;
        await checkStream();
        if (active.aborted) break;
        yield next.value;
      }
    } catch (error) {
      if (!active.aborted) throw error;
    } finally {
      clearTimeout(timer);
      end();
      void frames.return?.()?.catch(() => {});
    }
    if (failure !== undefined) throw failure;
  }

  return { check, checkStream, guard, signal: active };
}
