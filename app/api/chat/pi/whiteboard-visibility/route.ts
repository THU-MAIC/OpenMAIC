import { NextRequest } from 'next/server';

import { relayVisibility } from '@/lib/chat/pi/whiteboard-visibility-relay';
import { receiveLocalVisibility } from '@/lib/chat/pi/whiteboard-visibility';
import { apiError } from '@/lib/server/api-response';
import { resolveRequestOwner } from '@/lib/server/identity/resolve';
import {
  attachOwnerCookies,
  invalidOwnerCredentialResponse,
} from '@/lib/server/identity/with-owner';

export const runtime = 'nodejs';

const BODY_KEYS = new Set(['queryId', 'stageId', 'visibility']);

function validBody(value: unknown): value is {
  queryId: string;
  stageId: string;
  visibility: 'open' | 'closed';
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return (
    Reflect.ownKeys(body).every((key) => typeof key === 'string' && BODY_KEYS.has(key)) &&
    Object.hasOwn(body, 'queryId') &&
    Object.hasOwn(body, 'stageId') &&
    Object.hasOwn(body, 'visibility') &&
    typeof body.queryId === 'string' &&
    body.queryId.length > 0 &&
    typeof body.stageId === 'string' &&
    body.stageId.length > 0 &&
    (body.visibility === 'open' || body.visibility === 'closed')
  );
}

export async function POST(req: NextRequest): Promise<Response> {
  // The pending query is keyed by the learner key the Pi request resolved,
  // which is the request owner; only that owner can settle it.
  const owner = await resolveRequestOwner(req);
  if (!owner.ok) {
    return invalidOwnerCredentialResponse();
  }
  // Every answer carries the resolution's cookies (the anonymous owner's
  // renewal), errors included.
  return attachOwnerCookies(await settle(req, owner.principal.ownerId), owner.setCookies);
}

async function settle(req: NextRequest, learnerKey: string): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('INVALID_REQUEST', 400, 'Invalid whiteboard visibility response');
  }
  if (!validBody(body)) {
    return apiError('INVALID_REQUEST', 400, 'Invalid whiteboard visibility response');
  }

  const reply = { ...body, learnerKey };
  const local = receiveLocalVisibility(reply);
  if (local === 'accepted') return new Response(null, { status: 204 });
  if (local === 'missing' && (await relayVisibility(reply, req.signal))) {
    // Accepted for relay. Only the original process can confirm delivery.
    return new Response(null, { status: 202 });
  }
  return apiError('INVALID_REQUEST', 404, 'Whiteboard visibility query is not pending here');
}
