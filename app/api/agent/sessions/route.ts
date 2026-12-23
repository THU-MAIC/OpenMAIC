/**
 * Agent runtime control plane for session creation and listing.
 *
 * These handlers only use the durable session store; what a create writes is
 * decided in `lib/server/sessions/commands.ts`. A separately running worker
 * claims queued sessions after the request has returned.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { apiError } from '@/lib/server/api-response';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { MAX_SESSION_TEXT_LENGTH } from '@/lib/server/agent-runtime/limits';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { sessionQueueWait } from '@/lib/server/agent-runtime/queue-signal';
import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
import { SessionMaterialBindingError } from '@/lib/server/agent-runtime/session-materials';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { buildRequestOrigin, isValidClassroomId } from '@/lib/server/classroom-storage';
import { createSession, UnknownSkillError, type NewSession } from '@/lib/server/sessions/commands';
import { SessionTurnRefusedError } from '@/lib/server/generation-run-hooks/session-turn';
import { turnRefused } from '@/lib/server/agent-runtime/route-response';
import { decodeCourseRefs } from '@/lib/workbench/course-refs';

export const runtime = 'nodejs';

interface CreateSessionBody {
  prompt?: string;
  stageId?: string;
  skill?: string;
  /** Attach to an already-built classroom instead of starting a new course. */
  existingCourse?: boolean;
  /** Existing owner-library uploads to bind before the first run is queued. */
  materialIds?: unknown;
  /** Classrooms named on the opening message. */
  courseRefs?: unknown;
  /** The interface language the conversation starts in; an unsupported value is ignored. */
  locale?: unknown;
}

export async function POST(req: NextRequest) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  let body: CreateSessionBody = {};
  try {
    body = ((await req.json()) ?? {}) as CreateSessionBody;
  } catch {
    return apiError('INVALID_REQUEST', 400, 'invalid JSON body');
  }

  const existingCourse = body.existingCourse === true;
  const stageId = body.stageId?.toString().trim() || undefined;
  if (existingCourse && !stageId) {
    return apiError('MISSING_REQUIRED_FIELD', 400, 'existingCourse requires stageId');
  }
  if (existingCourse && stageId && !isValidClassroomId(stageId)) {
    return apiError('INVALID_REQUEST', 400, 'existingCourse stageId has an invalid format');
  }

  const explicitPrompt = (body.prompt ?? '').toString().trim();
  const prompt = explicitPrompt || (existingCourse ? (stageId ?? 'existing-course') : '');
  if (!prompt) {
    return apiError('MISSING_REQUIRED_FIELD', 400, 'prompt is required');
  }
  if (prompt.length > MAX_SESSION_TEXT_LENGTH) {
    return apiError(
      'INVALID_REQUEST',
      400,
      `prompt exceeds the ${MAX_SESSION_TEXT_LENGTH} character limit`,
    );
  }
  if (
    body.materialIds !== undefined &&
    (!Array.isArray(body.materialIds) || body.materialIds.some((id) => typeof id !== 'string'))
  ) {
    return apiError('INVALID_REQUEST', 400, 'materialIds must be an array of strings');
  }
  const materialIds = [...new Set(((body.materialIds ?? []) as string[]).map((id) => id.trim()))];
  if (materialIds.length > 20 || materialIds.some((id) => !id)) {
    return apiError('INVALID_REQUEST', 400, 'materialIds are invalid');
  }
  if (existingCourse && materialIds.length > 0) {
    return apiError(
      'INVALID_REQUEST',
      400,
      'existingCourse does not accept attachments; send them on the first message instead',
    );
  }
  const decodedCourseRefs = decodeCourseRefs(body.courseRefs ?? []);
  // Only a supported code is kept: it names the copy the run's tools load.
  const locale = supportedLocaleOf(body.locale);
  if (!decodedCourseRefs.ok) {
    return apiError('INVALID_REQUEST', 400, decodedCourseRefs.error);
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const courseRefs = decodedCourseRefs.refs;
    const hasOpeningContext = materialIds.length > 0 || courseRefs.length > 0;
    // Upstream classrooms do not carry an owner partition, so existing-course
    // sessions validate only the identifier format here. Full existence and
    // ownership validation is deferred until a later slice consumes stageId —
    // the upstream document store has no owner partition yet.
    let meta: Awaited<ReturnType<typeof createSession>>;
    try {
      const input: NewSession = {
        prompt,
        ...(stageId ? { stageId } : {}),
        existingCourse,
        // An EXPLICIT skill is a `?skill=` launch link, not composer UI.
        skill: (body.skill ?? '').toString().trim() || undefined,
        origin: buildRequestOrigin(req),
        ...(locale ? { locale } : {}),
        ...(hasOpeningContext
          ? {
              opening: {
                text: existingCourse ? explicitPrompt : prompt,
                materialIds,
                courseRefs,
                ...(locale ? { locale } : {}),
              },
            }
          : {}),
      };
      meta = await createSession(principal, input, req.headers);
    } catch (error) {
      if (error instanceof SessionTurnRefusedError) return turnRefused(error, responseHeaders);
      if (error instanceof UnknownSkillError) {
        return new NextResponse(
          JSON.stringify({
            success: false as const,
            errorCode: 'INVALID_REQUEST',
            error: error.message,
          }),
          { status: 400, headers: responseHeaders },
        );
      }
      if (error instanceof SessionMaterialBindingError) {
        return new Response('Not found', { status: 404, headers: responseHeaders });
      }
      // An anonymous identity that was claimed into an account starts nothing
      // under it; a busy claim answers 503 OWNER_BUSY.
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }

    // The queue-wait word rides on the creation response itself: the preview
    // knows at once whether a runner anywhere can pick this request up, with
    // no separate probe endpoint to poll (see sessionQueueWait).
    const queueWait = await sessionQueueWait(await getAgentSessionStore());
    return NextResponse.json(
      { ...meta, queueWait, ...(courseRefs.length ? { courseRefs } : {}) },
      { status: 202, headers: responseHeaders },
    );
  });
}

export async function GET(req: NextRequest) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    const store = await getAgentSessionStore();
    const sessions = await store.listSessionsByOwner(ownerId);
    return NextResponse.json(
      sessions.filter((session) => !isPBLRoleSession(session.id)),
      { headers: responseHeaders },
    );
  });
}
