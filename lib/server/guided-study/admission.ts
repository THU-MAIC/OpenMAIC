import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  askHost,
  HostRefusedError,
  withoutCredentials,
} from '@/lib/server/generation-run-hooks/admission';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import type { PblTeachingContext } from '@/lib/server/generation-run-hooks/types';

class TeachingWouldStart extends Error {
  constructor(readonly courseId: string) {
    super('This command would start a teaching step.');
  }
}

/**
 * Let the command itself decide whether it starts teaching. Only then roll
 * back its provisional key and release its locks before asking the host.
 * Both answers go through the same command again: access or progress may
 * have changed, or another request may have committed this key meanwhile.
 */
export async function withTeachingAdmission<T>(
  { principal, studyId, headers }: Omit<PblTeachingContext, 'courseId'>,
  apply: (tx: OwnerTransaction, beforeTeaching?: (courseId: string) => void) => Promise<T>,
): Promise<T> {
  const submit = (beforeTeaching?: (courseId: string) => void) =>
    withOwnerTransaction({ source: 'request', ownerId: principal.ownerId, principal }, (tx) =>
      apply(tx, beforeTeaching),
    );
  const { authorizePblTeaching, name } = getGenerationRunHooks();
  if (!authorizePblTeaching) return submit();

  let courseId: string;
  try {
    return await submit((id) => {
      throw new TeachingWouldStart(id);
    });
  } catch (error) {
    if (!(error instanceof TeachingWouldStart)) throw error;
    courseId = error.courseId;
  }

  const context = { principal, courseId, studyId, headers: withoutCredentials(headers) };
  try {
    await askHost(`authorizePblTeaching (${name})`, () => authorizePblTeaching(context), {
      code: 'INTERNAL_ERROR',
      message: 'The server could not check whether this teaching step may start.',
    });
  } catch (error) {
    if (!(error instanceof HostRefusedError)) throw error;
    return submit(() => {
      throw error;
    });
  }
  return submit();
}
