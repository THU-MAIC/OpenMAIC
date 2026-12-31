/**
 *   /api/v1/*
 *     The Runtime contract (`runtime/contract`) for this app's own pages: the
 *     same operations, bodies and answers as the Runtime's `/v1/*`, without a
 *     token. The owner is resolved here as for every other route, and the
 *     request goes on to the Runtime with this server's service key
 *     (`lib/server/runtime-forward`). Anything the contract does not define
 *     stays here (404 or 405).
 *
 *     A stream ends once the browser is signed out or signed in as someone else.
 *
 *     503 `RUNTIME_UNAVAILABLE` while the Runtime cannot be reached.
 */
import { answerBrowserRequest, withBodyRead } from '@/lib/server/runtime-forward/browser-request';
import { callRuntime } from '@/lib/server/runtime-forward/forward';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const forward = (req: Request): Promise<Response> =>
  answerBrowserRequest(
    req,
    withBodyRead((call) => callRuntime(call)),
  );

export { forward as GET, forward as POST, forward as PUT };
