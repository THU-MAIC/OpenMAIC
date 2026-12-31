/**
 * GET /api/generate-classroom/capabilities — what a classroom generation job
 * on this server is configured to do, and which uploads it can generate from.
 * Read-only; it sits behind the same access-code gate as every other API
 * route. The documented form of the Runtime contract's `getGenerationOptions`
 * (`lib/server/generation-options.ts`) for clients of the headless API.
 */

import { apiError, apiSuccess, type ApiErrorCode } from '@/lib/server/api-response';
import {
  attachOwnerCookies,
  invalidOwnerCredentialResponse,
} from '@/lib/server/identity/with-owner';
import { resolveRequestOwner } from '@/lib/server/identity/resolve';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';
import type { CallRuntime } from '@/lib/server/runtime-forward/forward';
import type { ErrorBody, GenerationOptions } from '@/runtime/contract/generated/sdk';

export async function GET(req: Request, _params: unknown, call: CallRuntime) {
  const owner = await resolveRequestOwner(req);
  if (!owner.ok) return invalidOwnerCredentialResponse();
  return attachOwnerCookies(await answerFor(owner.principal, req.signal, call), owner.setCookies);
}

async function answerFor(
  principal: OwnerPrincipal,
  signal: AbortSignal,
  call: CallRuntime,
): Promise<Response> {
  const answer = await call({
    operationId: 'getGenerationOptions',
    // This route tells an identity whose settings moved to an account what it
    // tells a new one: what the deployment itself can do.
    principal: (await isOwnerKnownRetired(principal.ownerId))
      ? { ...principal, assurance: 'minted' }
      : principal,
    signal,
  });
  if (!answer.ok) {
    const { error } = (await answer.json()) as ErrorBody;
    if (answer.status === 500) throw new Error(`The Runtime failed: ${error.message}`);
    return apiError(error.code as ApiErrorCode, answer.status, error.message);
  }
  const { capabilities, materials } = (await answer.json()) as GenerationOptions;
  return apiSuccess({ capabilities, materials });
}
