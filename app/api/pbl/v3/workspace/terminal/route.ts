import { sandboxPrincipalResponse } from '@/lib/server/sandbox/http';
import { sandboxInvalid } from '@/lib/sandbox/errors';
import { workbenchTerminal } from '@/lib/server/pbl-v3/workbench';
export const runtime = 'nodejs';
export async function GET(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const params = new URL(request.url).searchParams,
      id = params.get('id'),
      env = params.get('environmentId'),
      terminal = params.get('terminalId');
    if (!id || !env || !terminal)
      throw sandboxInvalid('A learning session, environment and terminal are required.');
    return new Response(await workbenchTerminal(principal, id, env, terminal, request.signal), {
      headers: { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' },
    });
  });
}
