import { DocumentNotFoundError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/runtime/pg';

import { abortable } from '@/lib/server/agent-runtime/abortable';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/** How long one check may wait on the database and the host library. */
const CHECK_TIMEOUT_MS = 5_000;
/** How often a stream that sends nothing checks again. */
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
 * timeout a {@link ClassroomAccessError}. `guard` checks again before each
 * frame it hands on and every `recheckMs` while none comes; on a refusal or a
 * failure it aborts the returned `signal`, drops what was read ahead and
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

  const check = async (): Promise<void> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      await abortable(
        authorizeCourseRead(db, principal, courseId),
        AbortSignal.any([timeout, active]),
      );
    } catch (error) {
      if (error instanceof DocumentNotFoundError || error instanceof ClassroomAccessError) {
        throw error;
      }
      if (timeout.aborted) throw new ClassroomAccessError('ACCESS_CHECK_TIMEOUT');
      throw new ClassroomAccessError('ACCESS_CHECK_FAILED');
    }
  };

  async function* guard<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
    const frames = source[Symbol.asyncIterator]();
    let failure: unknown;
    const fail = (error: unknown) => {
      failure ??= error;
      end(error);
    };
    // A check started before the frame was available cannot authorize it.
    let pending: Promise<void> | undefined;
    const recheck = () =>
      (pending ??= check()
        .catch(fail)
        .finally(() => (pending = undefined)));
    const timer = setInterval(() => void recheck(), recheckMs);
    try {
      while (!active.aborted) {
        const next = await abortable(frames.next(), active);
        if (next.done) break;
        if (pending) await pending;
        if (active.aborted) break;
        await recheck();
        if (active.aborted) break;
        yield next.value;
      }
    } catch (error) {
      if (!active.aborted) throw error;
    } finally {
      clearInterval(timer);
      end();
      void frames.return?.()?.catch(() => {});
    }
    if (failure !== undefined) throw failure;
  }

  return { check, guard, signal: active };
}
