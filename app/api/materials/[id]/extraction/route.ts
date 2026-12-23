/**
 * POST /api/materials/[id]/extraction — start one source's extraction: the
 * first time (an upload that deferred it) or again after a failure (Retry).
 *
 * Answers the source with the queue's own `status` and `queued`, whether this
 * request queued it. A course upload whose extraction is under way or
 * finished answers 409, as it always has; a library source answers 200 with
 * `queued: false`.
 */
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { usesClassicExtraction } from '@/lib/persistence/material-extraction-format';
import { ensureOwnerMaterialExtraction } from '@/lib/persistence/owner-material-extraction';
import { getOwnerMaterial, publicMaterial } from '@/lib/persistence/owner-materials';
import { ownerApiError, ownerJson } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { wakeOwnerMaterialExtractor } from '@/lib/server/materials/extractor-wake';
import {
  libraryNotFound,
  libraryPersistence,
  libraryWriteError,
} from '@/lib/server/materials/library-routes';

export const runtime = 'nodejs';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  const { id } = await params;
  return withRequestOwner(req, async ({ ownerId }, headers) => {
    try {
      const { pool, withTransaction } = await libraryPersistence();
      const outcome = await ensureOwnerMaterialExtraction(withTransaction, ownerId, id, {
        fence: 'request',
      });
      const material = outcome && (await getOwnerMaterial(pool, ownerId, id));
      if (!outcome || !material) return libraryNotFound(headers);
      if (outcome.queued) {
        wakeOwnerMaterialExtractor();
      } else if (usesClassicExtraction(material) || material.extraction?.origin === 'home') {
        const { extraction } = publicMaterial(material);
        return ownerApiError(
          'INVALID_REQUEST',
          409,
          `The material's extraction is ${extraction?.status ?? 'idle'}`,
          headers,
        );
      }
      return ownerJson({ ...outcome, material: publicMaterial(material) }, 200, headers);
    } catch (error) {
      return libraryWriteError(error, headers);
    }
  });
}
