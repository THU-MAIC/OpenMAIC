import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
/** Agent runtime control plane for durable follow-up messages. */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { apiError } from '@/lib/server/api-response';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { MAX_SESSION_TEXT_LENGTH } from '@/lib/server/agent-runtime/limits';
import { getAgentSessionStore } from '@/lib/server/agent-runtime/store';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { decodeElementRefs } from '@/lib/workbench/element-refs';
import { decodeCourseRefs } from '@/lib/workbench/course-refs';
import { decodeQuestionAnswer } from '@/lib/workbench/question-answer';
import { SessionMaterialBindingError } from '@/lib/server/agent-runtime/session-materials';
import {
  sendMessage,
  SessionNotFoundError,
  type SessionMessage,
} from '@/lib/server/sessions/commands';
import { SessionTurnRefusedError } from '@/lib/server/generation-run-hooks/session-turn';
import { turnRefused } from '@/lib/server/agent-runtime/route-response';

export const runtime = 'nodejs';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAgentRuntimeConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { id } = await params;
    if (isPBLRoleSession(id))
      return new Response('Not found', { status: 404, headers: responseHeaders });
    const store = await getAgentSessionStore();
    const meta = await store.getSession(id);
    if (!meta || meta.ownerId !== principal.ownerId) {
      return new Response('Not found', { status: 404, headers: responseHeaders });
    }

    let body: {
      text?: string;
      materialIds?: unknown;
      elementRefs?: unknown;
      courseRefs?: unknown;
      /** The interface language the message is sent from; an unsupported value is ignored. */
      locale?: unknown;
      /** How the message answers an `ask_user` question, when it does. */
      questionAnswer?: unknown;
    } = {};
    try {
      body = ((await req.json()) ?? {}) as typeof body;
    } catch {
      const response = apiError('INVALID_REQUEST', 400, 'invalid JSON body');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }

    const text = (body.text ?? '').toString().trim();
    if (
      body.materialIds !== undefined &&
      (!Array.isArray(body.materialIds) || body.materialIds.some((id) => typeof id !== 'string'))
    ) {
      const response = apiError('INVALID_REQUEST', 400, 'materialIds must be an array of strings');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    const materialIds = [...new Set((body.materialIds ?? []).map((id: string) => id.trim()))];
    if (materialIds.length > 20 || materialIds.some((id) => !id)) {
      const response = apiError('INVALID_REQUEST', 400, 'materialIds are invalid');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    const decodedElementRefs = decodeElementRefs(body.elementRefs ?? []);
    if (!decodedElementRefs.ok) {
      const response = apiError('INVALID_REQUEST', 400, decodedElementRefs.error);
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    const decodedCourseRefs = decodeCourseRefs(body.courseRefs ?? []);
    // Only a supported code is kept: it names the copy the run's tools load.
    const locale = supportedLocaleOf(body.locale);
    if (!decodedCourseRefs.ok) {
      const response = apiError('INVALID_REQUEST', 400, decodedCourseRefs.error);
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    // Provenance is metadata about the answer, never a reason to lose it: a
    // malformed value is dropped and the message is delivered without it.
    const decodedQuestionAnswer = decodeQuestionAnswer(body.questionAnswer);
    const questionAnswer = decodedQuestionAnswer.ok ? decodedQuestionAnswer.answer : undefined;
    if (!text && materialIds.length === 0) {
      const response = apiError('MISSING_REQUIRED_FIELD', 400, 'text is required');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
    if (text.length > MAX_SESSION_TEXT_LENGTH) {
      const response = apiError(
        'INVALID_REQUEST',
        400,
        `text exceeds the ${MAX_SESSION_TEXT_LENGTH} character limit`,
      );
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }

    try {
      const message: SessionMessage = {
        text,
        materialIds,
        elementRefs: decodedElementRefs.refs,
        courseRefs: decodedCourseRefs.refs,
        ...(locale ? { locale } : {}),
        // Only a message with text is an answer (the open-question rule).
        ...(text && questionAnswer ? { questionAnswer } : {}),
      };
      const posted = await sendMessage(principal, id, message, req.headers);
      return NextResponse.json(
        {
          id,
          message: { seq: posted.seq, text, delivery: posted.delivery },
          elementRefsAccepted: decodedElementRefs.refs.length > 0,
          courseRefsAccepted: decodedCourseRefs.refs.length > 0,
        },
        { status: 202, headers: responseHeaders },
      );
    } catch (error) {
      // The session or a material is gone since it was read above.
      if (error instanceof SessionNotFoundError || error instanceof SessionMaterialBindingError) {
        return new Response('Not found', { status: 404, headers: responseHeaders });
      }
      if (error instanceof SessionTurnRefusedError) return turnRefused(error, responseHeaders);
      const claimed = ownerWriteErrorResponse(error, responseHeaders);
      if (claimed) return claimed;
      throw error;
    }
  });
}
