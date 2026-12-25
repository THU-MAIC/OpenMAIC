/**
 * POST /api/pbl/v2/instructor
 *
 * Streams one Instructor turn back to the client as Server-Sent
 * Events. The client posts the full `PBLProjectV2` (small enough
 * that round-tripping it is fine, and it keeps the server stateless),
 * plus the learner's message text.
 *
 * The server agent reads the current milestone / microtask out of the
 * project, decides which tools to expose, runs the LLM loop, and
 * streams back token deltas + tool-call records + project_patch
 * events. The client applies the patches to its own copy of
 * `scene.content.projectV2`.
 */
import { modelAuthorizationResponse } from '@/lib/server/api-response';

import type { NextRequest } from 'next/server';

import { createLogger } from '@/lib/logger';
import { apiError } from '@/lib/server/api-response';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';

import { createSSEResponse } from '@/lib/pbl/v2/api/sse';
import { applyRequestLocaleToProject } from '@/lib/pbl/v2/api/locale';
import { runInstructorTurn, type InstructorPhase } from '@/lib/pbl/v2/agents/instructor';
import type { PBLProjectV2 } from '@/lib/pbl/v2/types';
import { connectionsOf } from '@/lib/server/connection-text';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';

const log = createLogger('PBL v2 Instructor API');

interface InstructorRequest {
  project: PBLProjectV2;
  userMessage: string;
  /** Optional override; defaults to 'instructing'. */
  phase?: InstructorPhase;
}

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handle(req));
}

async function handle(req: NextRequest): Promise<Response> {
  let body: InstructorRequest;
  try {
    body = (await req.json()) as InstructorRequest;
  } catch {
    return apiError('INVALID_REQUEST', 400, 'Request body must be valid JSON.');
  }

  if (!body?.project) {
    return apiError('MISSING_REQUIRED_FIELD', 400, '`project` is required.');
  }
  if (typeof body.userMessage !== 'string' || body.userMessage.trim().length === 0) {
    return apiError('MISSING_REQUIRED_FIELD', 400, '`userMessage` is required.');
  }

  let resolved;
  try {
    resolved = await resolveModelFromRequest(req, 'pbl-v2-runtime:instructor');
  } catch (err) {
    const authorization = modelAuthorizationResponse(err);
    if (authorization) return authorization;
    log.error('Model resolution failed:', err);
    return apiError('INVALID_REQUEST', 400, err instanceof Error ? err.message : String(err));
  }

  const { model, thinkingConfig } = resolved;
  const phase = body.phase ?? 'instructing';
  applyRequestLocaleToProject(req, body.project);

  return createSSEResponse(
    runInstructorTurn({
      project: body.project,
      userMessage: body.userMessage,
      phase,
      languageModel: model,
      thinkingConfig,
      signal: req.signal,
    }),
    { signal: req.signal, connections: connectionsOf(resolved) },
  );
}
