import { sandboxBody, sandboxPrincipalResponse } from '@/lib/server/sandbox/http';
import { sandboxInvalid } from '@/lib/sandbox/errors';
import {
  admitProjectPackages,
  exportProjectPackages,
  installProjectPackages,
  prepareProjectPackages,
} from '@/lib/server/pbl-v3/package-requests';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const body = await sandboxBody(request, 32 * 1024 * 1024);
    if (body.action === 'export')
      return Response.json(await exportProjectPackages(principal.ownerId, body.stageId, body.refs));
    if (body.action !== 'install')
      throw sandboxInvalid('Project packages and their scene bindings are required.');
    const projects = prepareProjectPackages(body.projects, body.scenes);
    const refusal = await admitProjectPackages(principal, request);
    if (refusal) return refusal;
    return Response.json(await installProjectPackages(principal.ownerId, projects));
  });
}
