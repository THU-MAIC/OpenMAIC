import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
/** Agent runtime control plane for reading and updating an owned session title. */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { apiError } from '@/lib/server/api-response';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { sessionQueueWait } from '@/lib/server/agent-runtime/queue-signal';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { isOwnerRetiredError, ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { renameSession, SessionNotFoundError } from '@/lib/server/sessions/commands';
import { normalizeSessionTitleOverride } from '@/lib/workbench/session-title';

export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    const { id } = await params;
    if (isPBLRoleSession(id))
      return new Response('Not found', { status: 404, headers: responseHeaders });
    const store = await getAgentSessionStore();
    const meta = await store.getSession(id);
    if (!meta || meta.ownerId !== ownerId) {
      return new Response('Not found', { status: 404, headers: responseHeaders });
    }
    // The queue-wait word rides on the session resource: a preview waiting on
    // this session re-reads the cluster's capacity with the status it already
    // polls, with no separate probe endpoint to hit (see sessionQueueWait).
    const queueWait = await sessionQueueWait(store);
    return NextResponse.json({ ...meta, queueWait }, { headers: responseHeaders });
  });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { id } = await params;
    if (isPBLRoleSession(id))
      return new Response('Not found', { status: 404, headers: responseHeaders });

    let body: { title?: unknown } | null;
    try {
      body = (await req.json()) as typeof body;
    } catch {
      const response = apiError('INVALID_REQUEST', 400, 'invalid JSON body');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'title')) {
      const response = apiError('MISSING_REQUIRED_FIELD', 400, 'title is required');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    if (body.title !== null && typeof body.title !== 'string') {
      const response = apiError('INVALID_REQUEST', 400, 'title must be a string or null');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    try {
      const title = await renameSession(principal, id, normalizeSessionTitleOverride(body.title));
      return NextResponse.json({ title }, { headers: responseHeaders });
    } catch (error) {
      // The sessions of a retired identity moved with the claim: it has none.
      if (error instanceof SessionNotFoundError || isOwnerRetiredError(error)) {
        return new Response('Not found', { status: 404, headers: responseHeaders });
      }
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }
  });
}
