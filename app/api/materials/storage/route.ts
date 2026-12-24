/**
 * GET /api/materials/storage — what holds the request owner's share of the
 * asset pool: the quota, the bytes in use, and that total split into the
 * owner's courses (largest first), the owner's materials, and the rest.
 *
 * The knowledge base's storage panel reads it when the panel opens. The
 * listing's `limits` carries the total alone (`./library/route.ts`), because
 * the listing is also the composer's picker.
 *
 * Gated like the rest of `/api/materials`: without the configured agent
 * runtime it answers a plain 404.
 */
import type { NextRequest } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { ownerJson } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { libraryPersistence } from '@/lib/server/materials/library-routes';
import { libraryStorage } from '@/lib/server/materials/library-view';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  if (!isAgentRuntimeConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async ({ ownerId }, headers) => {
    const { pool } = await libraryPersistence();
    return ownerJson(await libraryStorage(pool, ownerId), 200, headers);
  });
}
