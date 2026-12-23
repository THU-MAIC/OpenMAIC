import { sandboxBody, sandboxPrincipalResponse } from '@/lib/server/sandbox/http';
import { APPLICATION_SOURCE_HEADER } from '@/lib/pbl/v3/application';
import { applicationRequest } from '@/lib/server/pbl-v3/application';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) =>
    Response.json(
      await applicationRequest(
        principal,
        await sandboxBody(request),
        request.headers.get(APPLICATION_SOURCE_HEADER) ?? undefined,
        request.headers.get('origin') ?? undefined,
      ),
    ),
  );
}
