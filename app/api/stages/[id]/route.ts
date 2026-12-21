/**
 * /api/stages/[id] — read, rename, save, and delete one owned course document.
 *
 * Ownership is enforced by the store itself, not by a pre-check: every read
 * and write goes through the owner-bound document store, so a foreign or
 * missing id answers the identical 404 (the no-existence-oracle posture of
 * the agent-runtime routes), and a write into a foreign document is refused
 * inside the store's transaction (`persistStage` re-checks the owner scope).
 *
 * - GET    returns the whole document (stage + scenes + outline).
 * - PATCH  renames the course ({ name }), the reference's update path.
 * - PUT    saves a whole document ({ stage, scenes, outline? }) — the coarse
 *          "update stage document" write the UI saves through; the server
 *          bumps `stage.updatedAt` so the freshness signal sees the change.
 * - DELETE removes the course and its cascading child rows.
 *
 * Server persistence gates the family (see `app/api/stages/route.ts`): without
 * a DATABASE_URL it answers a plain 404; the agent runtime is not required.
 */
import { needsSizingUpgrade, SIZING_UPGRADE_REQUIRED } from '@/lib/persistence/slide-sizing';
import type { NextRequest } from 'next/server';

import { DocumentNotFoundError, DocumentVersionError, type MaicDocument } from '@openmaic/storage';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { apiError } from '@/lib/server/api-response';
import {
  getOwnerScopedDocumentStore,
  ownsWritableStage,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import { ownerApiError, ownerJson, ownerNotFound } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { STAGE_NAME_MAX_LENGTH } from '@/lib/server/agent-runtime/stage-limits';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

/** A save refused because the payload is not a structurally valid document. */
function isStoreValidationError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    error.message.startsWith('@openmaic/storage:') &&
    !(error instanceof DocumentNotFoundError) &&
    !(error instanceof DocumentVersionError)
  );
}

/** Map a store save failure onto the route's error surface. */
function mapSaveError(error: unknown, headers: Headers) {
  const claimed = ownerWriteErrorResponse(error, headers);
  if (claimed) return claimed;
  if (error instanceof DocumentNotFoundError) return ownerNotFound(headers);
  if (error instanceof DocumentVersionError) {
    // A document written by a newer client cannot be saved by this one.
    return ownerApiError(
      'INVALID_REQUEST',
      400,
      'document was written by a newer client; reload before saving',
      headers,
      error.message,
    );
  }
  if (isStoreValidationError(error)) {
    return ownerApiError('INVALID_REQUEST', 400, 'invalid stage document', headers, error.message);
  }
  throw error;
}

// GET /api/stages/[id] — the full document.
export async function GET(req: NextRequest, { params }: Params) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    const { id } = await params;
    const store = await getOwnerScopedDocumentStore(ownerId);
    const document = await store.loadDocument(id);
    if (!document) return ownerNotFound(responseHeaders);
    return ownerJson(document, 200, responseHeaders);
  });
}

// PATCH /api/stages/[id] — rename the course (owner-only).
export async function PATCH(req: NextRequest, { params }: Params) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('INVALID_REQUEST', 400, 'invalid JSON body');
  }
  const rawName = (body as { name?: unknown })?.name;
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    return apiError('INVALID_REQUEST', 400, 'name must be a non-empty string');
  }
  const name = rawName.trim();
  if (name.length > STAGE_NAME_MAX_LENGTH) {
    return apiError(
      'INVALID_REQUEST',
      400,
      `name exceeds the ${STAGE_NAME_MAX_LENGTH} character limit`,
    );
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { id } = await params;
    // The request principal marks these writes as user requests for the
    // persistence hooks (and the host create policy), not background writes.
    const store = await getOwnerScopedDocumentStore(principal);
    const document = await store.loadDocument(id);
    if (!document) return ownerNotFound(responseHeaders);
    try {
      await store.saveDocument({
        ...document,
        stage: { ...document.stage, name, updatedAt: Date.now() },
      });
    } catch (error) {
      return mapSaveError(error, responseHeaders);
    }
    return ownerJson({ success: true, name }, 200, responseHeaders);
  });
}

// PUT /api/stages/[id] — save a whole document.
export async function PUT(req: NextRequest, { params }: Params) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('INVALID_REQUEST', 400, 'invalid JSON body');
  }
  const candidate = body as {
    stage?: { id?: unknown; updatedAt?: unknown };
    scenes?: unknown;
  };
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof candidate.stage !== 'object' ||
    candidate.stage === null ||
    typeof candidate.stage.id !== 'string' ||
    !Array.isArray(candidate.scenes)
  ) {
    return apiError(
      'INVALID_REQUEST',
      400,
      'request body must be a stage document with `stage` and `scenes`',
    );
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { id } = await params;
    if (candidate.stage!.id !== id) {
      return ownerApiError(
        'INVALID_REQUEST',
        400,
        'document stage id does not match the requested stage',
        responseHeaders,
      );
    }
    const store = await getOwnerScopedDocumentStore(principal);
    // Save is existence-gated (the reference's update path is too): PUT
    // updates a course that exists; it must not resurrect a deleted one or
    // mint a course under a client-chosen id. The owner scope is re-checked
    // inside the write transaction, so a foreign id still refuses there.
    const existing = await store.loadDocument(id);
    if (!existing) return ownerNotFound(responseHeaders);
    if (needsSizingUpgrade(req)) {
      if (!(await ownsWritableStage(principal.ownerId, id))) return ownerNotFound(responseHeaders);
      return ownerJson(
        {
          error: {
            code: SIZING_UPGRADE_REQUIRED,
            message: 'Update the editor before saving slides.',
          },
        },
        409,
        responseHeaders,
      );
    }
    try {
      // The server is authoritative for "last modified": bumping updatedAt
      // keeps the manifest/freshness signal accurate for this route's writes.
      // The full payload is validated inside the store before anything is
      // persisted (invalid stage/scene shapes throw and map to 400 below).
      await store.saveDocument({
        ...(body as MaicDocument),
        stage: { ...(body as MaicDocument).stage, updatedAt: Date.now() },
      });
    } catch (error) {
      return mapSaveError(error, responseHeaders);
    }
    return ownerJson({ success: true }, 200, responseHeaders);
  });
}

// DELETE /api/stages/[id] — remove the course and its scenes/outline.
export async function DELETE(req: NextRequest, { params }: Params) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { id } = await params;
    const store = await getOwnerScopedDocumentStore(principal);
    try {
      await store.deleteDocument(id);
    } catch (error) {
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }
    return ownerJson({ ok: true }, 200, responseHeaders);
  });
}
