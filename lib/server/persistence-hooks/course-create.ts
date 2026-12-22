/**
 * How a course creation calls the registered hooks. Called only by the
 * transaction that inserted the course's ownership row, so each created course
 * is asked about exactly once; a save of an existing course never is.
 */
import { DocumentWriteRefusedError } from '@openmaic/storage';

import { createLogger } from '@/lib/logger';
import { insertCourseHostAttributes } from '@/lib/persistence/course-host-attributes';
import type { OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { validHostAttributes } from '@/lib/server/host-hook-attributes';

import type { CreateDecision, PersistenceHooks } from './types';

const log = createLogger('PersistenceHooks');

export type CreateHooks = Pick<
  PersistenceHooks,
  'name' | 'authorizeCreate' | 'onCreate' | 'courses'
>;

/** The code a refused course creation answers with, as `403`. */
export const CREATE_REFUSED = 'CREATE_REFUSED';

/**
 * The message a refusal carries on a background (agent run) write. Fixed, so a
 * host's refusal text -- meant for its own client -- never reaches a model
 * transcript through a tool error.
 */
export const BACKGROUND_CREATE_REFUSED_MESSAGE = 'course creation was refused by this deployment';

/**
 * How long `courses.authorizeCreate` may take. The transaction holds the
 * owner's and the course's locks meanwhile, so a host that never answers fails
 * the creation instead of holding them.
 */
export const COURSE_ADMISSION_TIMEOUT_MS = 5_000;

function isCreateDecision(value: unknown): value is CreateDecision {
  if (!value || typeof value !== 'object') return false;
  const decision = value as { allow?: unknown; message?: unknown };
  if (decision.allow === true) return true;
  return (
    decision.allow === false &&
    (decision.message === undefined || typeof decision.message === 'string')
  );
}

/** Pass an allowed creation; throw for a refusal, or for an answer that is neither. */
function assertAllowed(
  decision: unknown,
  hook: string,
  tx: OwnerTransaction,
  courseId: string,
): asserts decision is Extract<CreateDecision, { allow: true }> {
  if (!isCreateDecision(decision)) {
    // A host bug, not a refusal: surfaces as a 500 and still rolls back.
    throw new Error(
      `Persistence hooks ${hook} must resolve { allow: true } or { allow: false, message? }`,
    );
  }
  if (!decision.allow) {
    throw new DocumentWriteRefusedError(
      courseId,
      CREATE_REFUSED,
      tx.actor.source === 'request'
        ? (decision.message ?? 'course creation refused')
        : BACKGROUND_CREATE_REFUSED_MESSAGE,
    );
  }
}

async function withinAdmissionTimeout<T>(answer: () => Promise<T>, hook: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `Persistence hooks ${hook} did not answer within ${COURSE_ADMISSION_TIMEOUT_MS} ms`,
          ),
        ),
      COURSE_ADMISSION_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([answer(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ask the host about a course just created by `tx`, and tell it once that committed. */
export async function runCreateHooks(
  hooks: CreateHooks,
  tx: OwnerTransaction,
  courseId: string,
): Promise<void> {
  const { actor } = tx;
  if (hooks.authorizeCreate) {
    const decision: unknown = await hooks.authorizeCreate(tx.db, actor, courseId);
    assertAllowed(decision, `${hooks.name}: authorizeCreate`, tx, courseId);
  }
  if (hooks.onCreate) await hooks.onCreate(tx.db, actor, courseId);

  const { authorizeCreate, onCreated } = hooks.courses ?? {};
  let attributes: Readonly<Record<string, string>> = {};
  if (authorizeCreate) {
    const hook = `${hooks.name}: courses.authorizeCreate`;
    const decision: unknown = await withinAdmissionTimeout(
      async () => authorizeCreate({ actor, courseId }),
      hook,
    );
    assertAllowed(decision, hook, tx, courseId);
    attributes = validHostAttributes((decision as { attributes?: unknown }).attributes, hook);
    if (Object.keys(attributes).length > 0) {
      await insertCourseHostAttributes(tx.db, courseId, attributes);
    }
  }
  if (onCreated) {
    tx.afterCommit(async () => {
      try {
        await onCreated({ actor, courseId, attributes });
      } catch (error) {
        log.warn(
          `courses.onCreated (${hooks.name}) failed for course ${courseId}; the course stands`,
          error,
        );
      }
    });
  }
}
