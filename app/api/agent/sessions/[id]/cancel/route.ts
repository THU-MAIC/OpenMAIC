/**
 * Agent runtime control plane for cancellation.
 *
 * The route makes the request durable. The lease holder observes it and
 * writes the terminal event, keeping the event log single-writer.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { isOwnerRetiredError, ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import {
  cancelSession,
  SessionNotActiveError,
  SessionNotFoundError,
} from '@/lib/server/sessions/commands';

export const runtime = 'nodejs';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { id } = await params;
    try {
      await cancelSession(principal, id);
    } catch (error) {
      // The sessions of a retired identity moved with the claim: it has none.
      if (error instanceof SessionNotFoundError || isOwnerRetiredError(error)) {
        return new Response('Not found', { status: 404, headers: responseHeaders });
      }
      if (error instanceof SessionNotActiveError) {
        return NextResponse.json(
          { code: 'SESSION_ALREADY_TERMINAL', status: error.status, error: error.message },
          { status: 409, headers: responseHeaders },
        );
      }
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }
    return NextResponse.json(
      { id, cancelRequested: true },
      { status: 202, headers: responseHeaders },
    );
  });
}
