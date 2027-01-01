/** What the model services were used for, and what a generation of the owner can use. */
import { json, refuse, type OperationHandler } from '@/runtime/server/handler';
import { readGenerationOptions } from '@/lib/server/generation-options';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';
import { WorkspaceEndpointError } from '@/lib/server/model-config/media';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { isTimeZone, readUsageSummary } from '@/lib/server/usage-summary';

import { currentOwner, ownerRetired } from './owner-command';

export const getUsage: OperationHandler<'getUsage'> = currentOwner(async ({ query }) => {
  const { months, days, timeZone } = query;
  if (timeZone !== undefined && !isTimeZone(timeZone)) {
    return refuse(400, 'INVALID_REQUEST', 'Unknown time zone');
  }
  return json(200, await readUsageSummary({ months: months?.split(','), days, timeZone }));
});

export const getGenerationOptions: OperationHandler<'getGenerationOptions'> = async ({
  caller: { principal },
}) => {
  // An owner that this very request created has no settings yet, and cannot have been claimed.
  const workspaceId = principal.assurance === 'minted' ? null : principal.ownerId;
  if (workspaceId !== null && (await isOwnerKnownRetired(workspaceId))) return ownerRetired();
  try {
    return json(200, await readGenerationOptions(workspaceId));
  } catch (error) {
    if (error instanceof ModelAuthorizationError) {
      return refuse(error.httpStatus, error.code, error.message);
    }
    if (error instanceof WorkspaceEndpointError) return refuse(403, 'INVALID_URL', error.message);
    throw error;
  }
};
