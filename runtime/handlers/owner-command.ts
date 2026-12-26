/**
 * The answer of a command that runs in one transaction of its owner and
 * records its key there (`lib/persistence/runtime-commands.ts`): the receipt,
 * or the refusal the failure stands for. A resource adds the refusals only it
 * has with `refusalOf`.
 */
import {
  DocumentNotFoundError,
  DocumentVersionError,
  isDocumentWriteRefusedError,
} from '@openmaic/storage';

import {
  hostErrorCode,
  type CommandReceipt,
  type OperationId,
  type ResourceRef,
} from '@/runtime/contract';
import { refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import {
  isLockContention,
  isOwnerBusyError,
  isOwnerRetiredError,
  OWNER_BUSY,
  OWNER_RETIRED,
  retiredCredentialCookies,
} from '@/lib/persistence/owner-merges';
import { isStorableText } from '@/lib/persistence/owner-bound-document-store';
import { CommandKeyReusedError, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';

/** The browser drops the identity that was claimed, or it would be refused for as long as it keeps the cookie. */
export const ownerRetired = () =>
  refuse(403, OWNER_RETIRED, 'This identity was merged into an account; sign in to continue.', {
    'set-cookie': [...retiredCredentialCookies()],
  });

/** A read's handler, for an owner that was not claimed. A write is refused in its transaction. */
export const currentOwner =
  <Id extends OperationId>(handler: OperationHandler<Id>): OperationHandler<Id> =>
  async (context) =>
    (await isOwnerKnownRetired(context.caller.principal.ownerId))
      ? ownerRetired()
      : handler(context);

export const notFound = () => refuse(404, 'NOT_FOUND', 'Not found');

/** The refusal of a body whose text PostgreSQL cannot hold, if any of `texts` is such. */
export function unstorable(...texts: (string | undefined)[]): ErrorResult | undefined {
  return texts.every((text) => isStorableText(text ?? ''))
    ? undefined
    : refuse(400, 'INVALID_REQUEST', 'The body holds text that cannot be stored');
}

export async function ownerCommand(
  type: ResourceRef['type'],
  idempotencyKey: string,
  apply: () => Promise<AcceptedCommand>,
  refusalOf: (error: unknown) => ErrorResult | undefined = () => undefined,
): Promise<{ kind: 'json'; status: number; body: CommandReceipt } | ErrorResult> {
  try {
    const { id, seq, duplicate } = await apply();
    const body = { idempotencyKey, duplicate, resource: { type, id }, seq };
    return { kind: 'json', status: 202, body };
  } catch (error) {
    const refusal = refusalOf(error) ?? commonRefusal(error);
    if (!refusal) throw error;
    return refusal;
  }
}

/** The refusal of a failure every write of an owner may have. */
export function commonRefusal(error: unknown): ErrorResult | undefined {
  if (error instanceof CommandKeyReusedError) {
    return refuse(409, 'IDEMPOTENCY_KEY_REUSED', error.message);
  }
  if (isOwnerRetiredError(error)) return ownerRetired();
  if (isOwnerBusyError(error) || isLockContention(error)) {
    return refuse(503, OWNER_BUSY, 'Another change is in progress; try again', {
      'retry-after': '2',
    });
  }
  if (isDocumentWriteRefusedError(error)) {
    // A course its generation still writes will take the command later.
    const status = error.code === 'COURSE_GENERATING' ? 409 : 403;
    return refuse(status, hostErrorCode(error.code), error.message);
  }
  if (error instanceof DocumentNotFoundError) return notFound();
  if (error instanceof DocumentVersionError) {
    const message = 'The course was written by a newer version of OpenMAIC';
    return refuse(409, 'COURSE_VERSION_UNSUPPORTED', message);
  }
  return undefined;
}
