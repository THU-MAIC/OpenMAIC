/**
 * The `sessions` resource: the owner's workbench conversations
 * (`lib/server/sessions/**`), in the contract's shapes.
 *
 * A conversation of another owner, a deleted one and one of project-based
 * learning answer the same 404 as an unknown one.
 */
import { AgentSessionQuestionClosedError, DocumentNotFoundError } from '@openmaic/storage';

import {
  DEFAULT_SESSION_PAGE,
  hostErrorCode,
  SESSION_PROMPT_PREVIEW,
  type OperationId,
} from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { isStorableText } from '@/lib/persistence/owner-bound-document-store';
import { SessionMaterialBindingError } from '@/lib/server/agent-runtime/session-materials';
import { followFrames, RUN_EVENTS_POLL_INTERVAL_MS } from '@/lib/server/generation/run/stream';
import { SessionTurnRefusedError } from '@/lib/server/generation-run-hooks/session-turn';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import {
  InvalidAnswerError,
  SessionNotActiveError,
  SessionNotFoundError,
  UnknownSkillError,
} from '@/lib/server/sessions/commands';
import {
  answerQuestionOnce,
  cancelSessionOnce,
  createSessionOnce,
  deleteSessionOnce,
  renameSessionOnce,
  sendMessageOnce,
} from '@/lib/server/sessions/keyed-commands';
import {
  listSessions as readSessions,
  readSession,
  readSessionFrames,
  type SessionFrame,
  type SessionListPosition,
} from '@/lib/server/sessions/read';
import { decodeCourseRefs } from '@/lib/workbench/course-refs';
import { decodeElementRefs } from '@/lib/workbench/element-refs';

import { headersOf, requestHeaders } from './hook-headers';
import { notFound, ownerCommand, unstorable } from './owner-command';
import { takeStreamSlot } from './stream-slot';

const invalid = (message: string) => refuse(400, 'INVALID_REQUEST', message);

/** The handler, where there is an agent to talk to. */
const served =
  <Id extends OperationId>(handler: OperationHandler<Id>): OperationHandler<Id> =>
  async (context) =>
    isAgentRuntimeConfigured()
      ? handler(context)
      : refuse(501, 'NOT_IMPLEMENTED', 'The agent is not enabled on this runtime');

/** The refusals only a command on a conversation has. */
function refusalOf(error: unknown): ErrorResult | undefined {
  if (error instanceof SessionNotFoundError) return notFound();
  if (error instanceof SessionTurnRefusedError) {
    return refuse(error.status, hostErrorCode(error.code), error.message, headersOf(error.headers));
  }
  if (error instanceof SessionNotActiveError) {
    return refuse(409, 'SESSION_NOT_ACTIVE', error.message);
  }
  if (error instanceof AgentSessionQuestionClosedError) {
    return refuse(409, 'QUESTION_CLOSED', 'The question was already answered, or is not one');
  }
  if (error instanceof InvalidAnswerError) return refuse(400, 'INVALID_ANSWER', error.message);
  if (error instanceof UnknownSkillError) return refuse(400, 'UNKNOWN_SKILL', error.message);
  if (error instanceof SessionMaterialBindingError) {
    return refuse(404, 'MATERIAL_NOT_FOUND', error.message);
  }
  if (error instanceof DocumentNotFoundError) {
    return refuse(404, 'COURSE_NOT_FOUND', 'No such course');
  }
  if (error instanceof ModelAuthorizationError) {
    return refuse(error.httpStatus, error.code, error.message);
  }
  return undefined;
}

const command = (key: string, apply: Parameters<typeof ownerCommand>[2]) =>
  ownerCommand('session', key, apply, refusalOf);

/** The cursor: the last conversation of a page as `[activity, id]`. */
const encodeCursor = ({ activity, id }: SessionListPosition): string =>
  Buffer.from(JSON.stringify([activity, id])).toString('base64url');

function decodeCursor(cursor: string): SessionListPosition | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [activity, id] = value as unknown[];
    if (!Number.isSafeInteger(activity) || typeof id !== 'string' || !isStorableText(id)) {
      return null;
    }
    return { activity: activity as number, id };
  } catch {
    return null;
  }
}

export const listSessions = served<'listSessions'>(async ({ caller, query }) => {
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (after === null) return invalid('cursor is not one this runtime gave out');
  const { sessions, next } = await readSessions(caller.principal.ownerId, {
    limit: query.limit ?? DEFAULT_SESSION_PAGE,
    after,
    promptLength: SESSION_PROMPT_PREVIEW,
  });
  return json(200, { sessions, ...(next ? { nextCursor: encodeCursor(next) } : {}) });
});

export const getSessionSnapshot = served<'getSessionSnapshot'>(async ({ caller, params }) => {
  const { ownerId } = caller.principal;
  const session = await readSession(ownerId, params.id!, SESSION_PROMPT_PREVIEW);
  return session ? json(200, session) : notFound();
});

export const streamSessionEvents = served<'streamSessionEvents'>(async (context) => {
  const id = context.params.id!;
  const { ownerId } = context.caller.principal;
  if (!(await readSession(ownerId, id, 0))) return notFound();
  const refusal = takeStreamSlot(context);
  if (refusal) return refusal;
  const frames = followFrames(readSessionFrames(ownerId, id, context.afterSeq), {
    wakeup: { kind: 'session', sessionId: id },
    pollIntervalMs: RUN_EVENTS_POLL_INTERVAL_MS,
    signal: context.signal,
  });
  return { kind: 'stream', frames: contractFrames(frames) };
});

async function* contractFrames(frames: AsyncIterable<SessionFrame>) {
  for await (const frame of frames) {
    if (frame.type === 'gone') return;
    if (frame.type === 'caught_up') {
      yield { frame };
      continue;
    }
    const { id: seq, ts, attempt, type, data } = frame.event;
    yield {
      frame: { seq, ts, attempt, type, data: publicData(data), phase: frame.phase },
      cursor: seq,
    };
  }
}

/** An event's data without the process that ran the turn, which is no client's concern. */
function publicData(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const { workerId: _workerId, pid: _pid, ...rest } = data as Record<string, unknown>;
  return rest;
}

/** What a message is sent with, in the form it is stored in; or why it cannot be. */
function messageParts(body: {
  text: string;
  materialIds?: string[];
  courseRefs?: unknown;
  elementRefs?: unknown;
  locale?: string;
}) {
  const elementRefs = decodeElementRefs(body.elementRefs ?? []);
  if (!elementRefs.ok) return { refused: invalid(elementRefs.error) };
  const text = body.text.trim();
  const materialIds = [...new Set((body.materialIds ?? []).map((id) => id.trim()))];
  const refused = unstorable(text, ...materialIds);
  if (refused) return { refused };
  if (!text && materialIds.length === 0 && elementRefs.refs.length === 0) {
    return { refused: invalid('The message is empty') };
  }
  const courseRefs = decodeCourseRefs(body.courseRefs ?? []);
  if (!courseRefs.ok) return { refused: invalid(courseRefs.error) };
  const locale = supportedLocaleOf(body.locale);
  return {
    message: {
      text,
      materialIds,
      courseRefs: courseRefs.refs,
      elementRefs: elementRefs.refs,
      ...(locale ? { locale } : {}),
    },
  };
}

export const createSession = served<'createSession'>(async (context) => {
  const { caller, idempotencyKey, body } = context;
  const parts = messageParts(body);
  if (parts.refused) return parts.refused;
  const skill = body.skill?.trim();
  const { courseId } = body;
  const { elementRefs, ...message } = parts.message;
  if (elementRefs.length > 0 && !courseId) {
    return invalid('elementRefs need the courseId of their course');
  }
  return (
    unstorable(skill, courseId) ??
    command(idempotencyKey, () =>
      createSessionOnce(
        caller.principal,
        idempotencyKey,
        {
          ...message,
          // Named only when there are any: a key stands for the command as it was
          // recorded, and before contract 0.9.0 one had no such field.
          ...(elementRefs.length > 0 ? { elementRefs } : {}),
          ...(skill ? { skill } : {}),
          ...(courseId ? { courseId } : {}),
        },
        requestHeaders(context.headers),
      ),
    )
  );
});

export const sendSessionMessage = served<'sendSessionMessage'>(
  async ({ caller, idempotencyKey, params, body, headers }) => {
    const parts = messageParts(body);
    if (parts.refused) return parts.refused;
    return command(idempotencyKey, () =>
      sendMessageOnce(
        caller.principal,
        idempotencyKey,
        params.id!,
        parts.message,
        requestHeaders(headers),
      ),
    );
  },
);

export const answerSessionQuestion = served<'answerSessionQuestion'>(
  async ({ caller, idempotencyKey, params, body, headers }) => {
    const { questionSeq, source, optionIds = [] } = body;
    const text = body.text?.trim() ?? '';
    return (
      unstorable(text, ...optionIds) ??
      command(idempotencyKey, () =>
        answerQuestionOnce(
          caller.principal,
          idempotencyKey,
          params.id!,
          { questionSeq, source, optionIds, text },
          requestHeaders(headers),
        ),
      )
    );
  },
);

export const cancelSession = served<'cancelSession'>(({ caller, idempotencyKey, params }) =>
  command(idempotencyKey, () => cancelSessionOnce(caller.principal, idempotencyKey, params.id!)),
);

export const renameSession = served<'renameSession'>(
  async ({ caller, idempotencyKey, params, body }) => {
    const title = body.title?.trim() ?? null;
    return (
      unstorable(title ?? undefined) ??
      command(idempotencyKey, () =>
        renameSessionOnce(caller.principal, idempotencyKey, params.id!, title),
      )
    );
  },
);

export const deleteSession = served<'deleteSession'>(({ caller, idempotencyKey, params }) =>
  command(idempotencyKey, () => deleteSessionOnce(caller.principal, idempotencyKey, params.id!)),
);
