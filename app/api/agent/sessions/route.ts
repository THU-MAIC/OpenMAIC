/**
 * Agent runtime control plane for session creation and listing.
 *
 * These handlers only use the durable session store. A separately running
 * worker claims queued sessions after the request has returned.
 */
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { apiError } from '@/lib/server/api-response';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { MAX_SESSION_TEXT_LENGTH } from '@/lib/server/agent-runtime/limits';
import { findSkill, inferSkillIdFromPrompt, listSkills } from '@/lib/server/agent-runtime/skills';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { sessionQueueWait } from '@/lib/server/agent-runtime/queue-signal';
import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
import { scheduleConversationTitle } from '@/lib/server/agent-runtime/conversation-title-task';
import {
  bindOwnerMaterialsToSession,
  SessionMaterialBindingError,
} from '@/lib/server/agent-runtime/session-materials';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { ownerRetiredResponse, ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { buildRequestOrigin, isValidClassroomId } from '@/lib/server/classroom-storage';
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

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    await assertWorkspaceModelsAuthorized(ownerId, [
      'agent',
      'agent.title',
      'image',
      'video',
      'tts',
      'asr',
      'webSearch',
    ]);
    // An EXPLICIT skill — a `?skill=` launch link, not composer UI — is
    // rejected here rather than at claim time: a session created with a typo'd
    // skill would otherwise sit queued and then quietly build an ordinary
    // conversation. The runner's `findSkill` matches a reference by id OR name
    // (a user skill's natural handle is `name`, `my-*`), so the route validates
    // with the same lookup and freezes the resolved id.
    let explicitSkillId = (body.skill ?? '').toString().trim() || undefined;
    if (explicitSkillId) {
      const found = await findSkill(explicitSkillId, ownerId);
      if (!found) {
        const known = await listSkills(ownerId);
        return new NextResponse(
          JSON.stringify({
            success: false as const,
            errorCode: 'INVALID_REQUEST',
            error: `unknown skill "${explicitSkillId}"; installed: ${
              known.map((s) => s.id).join(', ') || '(none)'
            }`,
          }),
          { status: 400, headers: responseHeaders },
        );
      }
      explicitSkillId = found.id;
    }
    /**
     * Otherwise, read the skill off the message itself.
     *
     * Skills are written as `/handle` TEXT — there is no chip and no skill
     * field in the UI, because an input box is an input box. Nothing needs to
     * parse that text for the agent (skills are listed in the system prompt
     * and opened with pi's native `read`), but the session's `skillId` still
     * feeds the outline-constraint pointer. So the SERVER recognises the
     * structure in the text and records it.
     *
     * Forgiving by design: an unrecognised handle simply means no skill — never
     * an error, never a fallback to a default — and the text stays in the
     * prompt either way, so the model still sees what the user asked for.
     */
    const skillId = explicitSkillId ?? (await inferSkillIdFromPrompt(prompt, ownerId));

    // Upstream classrooms do not carry an owner partition, so existing-course
    // sessions validate only the identifier format here. Full existence and
    // ownership validation is deferred until a later slice consumes stageId —
    // the upstream document store has no owner partition yet.
    const store = await getAgentSessionStore();
    // A request still presenting an anonymous identity that was claimed into
    // an account starts nothing under it (lib/persistence/owner-merges.ts).
    if ((await store.readRetirement(ownerId)) !== null) {
      return ownerRetiredResponse(responseHeaders);
    }
    const hasOpeningContext = materialIds.length > 0 || decodedCourseRefs.refs.length > 0;
    // A create racing a claim of this owner is written for the account, as if
    // it had committed just before the claim (the store forwards under the
    // owner's identity lock); a busy claim answers 503 OWNER_BUSY.
    let meta: Awaited<ReturnType<typeof store.createSession>>;
    try {
      meta = await store.createSession({
        ownerId,
        prompt,
        ...(stageId ? { stageId } : {}),
        ...(skillId ? { skillId } : {}),
        existingCourse,
        titleState: 'pending',
        origin: buildRequestOrigin(req),
        ...(locale ? { locale } : {}),
        // Keep the runner from claiming the session until its opening materials
        // and references are durable. postUserMessage below atomically requeues it.
        ...(existingCourse || hasOpeningContext ? { status: 'succeeded' as const } : {}),
      });
    } catch (error) {
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }

    // The queue-wait word rides on the creation response itself: the preview
    // knows at once whether a runner anywhere can pick this request up, with
    // no separate probe endpoint to poll (see sessionQueueWait).
    const queueWait = await sessionQueueWait(store);

    if (!hasOpeningContext) {
      if (!existingCourse) scheduleConversationTitle(meta.id, ownerId);
      return NextResponse.json({ ...meta, queueWait }, { status: 202, headers: responseHeaders });
    }

    try {
      const openingText = existingCourse ? explicitPrompt : prompt;
      const materials = materialIds.length
        ? await bindOwnerMaterialsToSession(meta.id, ownerId, materialIds)
        : [];
      await store.postUserMessage(
        meta.id,
        {
          text: openingText,
          ...(materials.length ? { materials } : {}),
          ...(decodedCourseRefs.refs.length ? { courseRefs: decodedCourseRefs.refs } : {}),
          ...(locale ? { locale } : {}),
        },
        { expectedOwnerId: ownerId },
      );
      if (openingText) scheduleConversationTitle(meta.id, ownerId);
      return NextResponse.json(
        {
          ...meta,
          status: 'queued',
          queueWait,
          ...(decodedCourseRefs.refs.length ? { courseRefs: decodedCourseRefs.refs } : {}),
        },
        { status: 202, headers: responseHeaders },
      );
    } catch (error) {
      await store.softDeleteSession(meta.id, ownerId).catch(() => false);
      if (error instanceof SessionMaterialBindingError) {
        return new Response('Not found', { status: 404, headers: responseHeaders });
      }
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }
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
