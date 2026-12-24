/** What the `/api/plan-accounts/*` routes share. */
import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { createLogger } from '@/lib/logger';
import { isSameOriginJsonRequest } from '@/lib/persistence/owner-claim-http';
import { capBodyStream } from '@/lib/server/capped-stream';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

import { PlanAccountProviderError } from './oauth';

const log = createLogger('PlanAccounts');

export class PlanAccountRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PlanAccountRequestError';
  }
}

/** Run a settings request for its owner: same-origin JSON, never cached. */
export async function planAccountRoute(
  request: Request,
  handle: (ownerId: string, body: Record<string, unknown>) => Promise<object>,
): Promise<Response> {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  return withRequestOwner(request, async ({ ownerId }, headers) => {
    headers.set('cache-control', 'no-store');
    const refuse = (status: number, code: string, message: string) =>
      Response.json({ error: { code, message } }, { status, headers });
    if (!isSameOriginJsonRequest(request)) {
      return refuse(403, 'INVALID_REQUEST', 'Cross-origin requests are refused');
    }
    let body: unknown;
    try {
      body = JSON.parse(await new Response(capBodyStream(request.body!, 8192).stream).text());
    } catch {
      return refuse(400, 'INVALID_REQUEST', 'Body must be JSON');
    }
    try {
      return Response.json(await handle(ownerId, Object(body)), { headers });
    } catch (error) {
      if (error instanceof PlanAccountRequestError) {
        return refuse(error.status, error.code, error.message);
      }
      if (!(error instanceof PlanAccountProviderError)) throw error;
      log.warn('A plan sign-in could not start:', error);
      return refuse(502, 'PROVIDER_UNREACHABLE', 'The plan provider could not be reached');
    }
  });
}
