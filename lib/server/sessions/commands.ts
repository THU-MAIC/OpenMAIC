/**
 * What an owner does to its workbench conversations, one function per command
 * and one transaction per call. Callers check their input's shape and turn the
 * errors into their own responses.
 *
 * A command is in two halves. What needs no transaction, or must not hold one
 * (the check that the owner's models may be used, the lookup of a skill), comes
 * first: {@link authorizeTurn}, {@link prepareSession}. The `…In` half then
 * makes the whole change in an open owner transaction, so a caller with more to
 * commit, such as the record of a command's key, runs it in its own
 * ({@link withSessionTransaction}). What must follow only a durable change is
 * registered with `afterCommit` there.
 *
 * Refusals: {@link SessionNotFoundError}, also for another owner's conversation
 * and a project-learning one, which shares the tables but is not a workbench
 * conversation; `SessionMaterialBindingError`; {@link UnknownSkillError};
 * {@link InvalidAnswerError}; `AgentSessionQuestionClosedError`;
 * {@link SessionNotActiveError}; `ModelAuthorizationError`; and those of the
 * owner's transaction (`ownerWriteErrorResponse`).
 */
import {
  AgentSessionQuestionClosedError,
  type AgentSessionMeta,
  type AgentSessionQuestionAnswer,
  type PostAgentUserMessageOptions,
  type PostAgentUserMessageResult,
} from '@openmaic/storage';

import { createWorkbenchTranslator } from '@/lib/i18n/workbench';
import { defaultLocale, type Locale } from '@/lib/i18n/types';
import { isPBLRoleSession } from '@/lib/pbl/v3/session-kind';
import { withOwnerTransaction, type OwnerTransaction } from '@/lib/persistence/owner-transaction';
import { scheduleConversationTitle } from '@/lib/server/agent-runtime/conversation-title-task';
import {
  bindOwnerMaterialsIn,
  getSessionMaterialQueryable,
} from '@/lib/server/agent-runtime/session-materials';
import { findSkill, inferSkillIdFromPrompt, listSkills } from '@/lib/server/agent-runtime/skills';
import { agentSessionStoreIn } from '@/lib/server/agent-runtime/store';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';
import type { CourseRef } from '@/lib/workbench/course-refs';
import type { ElementRef } from '@/lib/workbench/element-refs';
import { formAnswerText, isFreeTextOption } from '@/lib/workbench/question-answer-text';

/** The owner has no such conversation. */
export class SessionNotFoundError extends Error {
  constructor() {
    super('No such session');
    this.name = 'SessionNotFoundError';
  }
}

/** The conversation is not queued or running, so there is nothing to stop. */
export class SessionNotActiveError extends Error {
  constructor(readonly status: AgentSessionMeta['status']) {
    super(`session is already ${status}`);
    this.name = 'SessionNotActiveError';
  }
}

export class UnknownSkillError extends Error {
  constructor(skill: string, installed: readonly string[]) {
    super(`unknown skill "${skill}"; installed: ${installed.join(', ') || '(none)'}`);
    this.name = 'UnknownSkillError';
  }
}

/** The answer does not fit the question it is given to. */
export class InvalidAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAnswerError';
  }
}

/** Run `body` as one write of the owner to its conversations and their materials. */
export async function withSessionTransaction<T>(
  principal: OwnerPrincipal,
  body: (tx: OwnerTransaction) => Promise<T>,
): Promise<T> {
  // Provisions the tables these writes touch, on a connection of its own.
  await getSessionMaterialQueryable();
  return withOwnerTransaction({ source: 'request', ownerId: principal.ownerId, principal }, body);
}

/**
 * Whether the owner may have the agent take another turn, asked before the
 * transaction of every command that starts one: create, send and answer.
 */
export async function authorizeTurn({ ownerId }: OwnerPrincipal): Promise<void> {
  await assertWorkspaceModelsAuthorized(ownerId, [
    'agent',
    'agent.title',
    'image',
    'video',
    'tts',
    'asr',
    'webSearch',
  ]);
}

export interface SessionMessage {
  /** Blank only beside materials or references. */
  text: string;
  materialIds?: readonly string[];
  elementRefs?: readonly ElementRef[];
  courseRefs?: readonly CourseRef[];
  locale?: Locale;
  /** How the text answers a question, for the record; a closed question does not refuse it. */
  questionAnswer?: AgentSessionQuestionAnswer;
}

export interface NewSession {
  /** The words it is started with, shown until it has a title. Blank when the opening has none. */
  prompt: string;
  /** A course to work on. It must exist already when `existingCourse` is set. */
  stageId?: string;
  existingCourse?: boolean;
  /** The id or name of a skill; without one, a `/handle` in the prompt names it. */
  skill?: string;
  origin?: string;
  locale?: Locale;
  /**
   * The first message, when it is more than the prompt. A conversation on an
   * existing course waits for its first message if it is given none.
   */
  opening?: Omit<SessionMessage, 'questionAnswer'>;
}

/** A {@link NewSession} whose skill was looked up. */
export type PreparedSession = Omit<NewSession, 'skill'> & { skillId?: string };

export async function createSession(
  principal: OwnerPrincipal,
  input: NewSession,
): Promise<AgentSessionMeta> {
  await authorizeTurn(principal);
  const session = await prepareSession(principal, input);
  return withSessionTransaction(principal, (tx) => createSessionIn(tx, session));
}

/**
 * Look up the skill. One that is asked for by name is refused here when it is
 * not installed: the session would otherwise sit queued and then quietly build
 * an ordinary conversation. The runner's `findSkill` matches a reference by id
 * OR name (a user skill's natural handle is `name`, `my-*`), so this uses the
 * same lookup and freezes the resolved id.
 *
 * Otherwise the skill is read off the message itself. Skills are written as
 * `/handle` TEXT: there is no skill field in the composer. Forgiving by design:
 * an unrecognised handle simply means no skill, and the text stays in the
 * prompt either way, so the model still sees what the user asked for.
 */
export async function prepareSession(
  { ownerId }: OwnerPrincipal,
  { skill, ...session }: NewSession,
): Promise<PreparedSession> {
  if (!skill) {
    const skillId = await inferSkillIdFromPrompt(session.prompt, ownerId);
    return { ...session, ...(skillId ? { skillId } : {}) };
  }
  const found = await findSkill(skill, ownerId);
  if (!found) {
    throw new UnknownSkillError(
      skill,
      (await listSkills(ownerId)).map(({ id }) => id),
    );
  }
  return { ...session, skillId: found.id };
}

/** Create the conversation with its first message. No runner sees one without the other. */
export async function createSessionIn(
  tx: OwnerTransaction,
  { opening, existingCourse = false, ...session }: PreparedSession,
): Promise<AgentSessionMeta> {
  const { ownerId } = tx.actor;
  const meta = await agentSessionStoreIn(tx.db).createSession({
    ...session,
    ownerId,
    existingCourse,
    titleState: 'pending',
    ...(existingCourse && !opening ? { status: 'succeeded' as const } : {}),
  });
  if (opening) await postIn(tx, meta.id, opening);
  else if (!existingCourse) titleAfterCommit(tx, meta.id);
  return meta;
}

export async function sendMessage(
  principal: OwnerPrincipal,
  sessionId: string,
  message: SessionMessage,
): Promise<PostAgentUserMessageResult> {
  await authorizeTurn(principal);
  return withSessionTransaction(principal, (tx) => sendMessageIn(tx, sessionId, message));
}

export async function sendMessageIn(
  tx: OwnerTransaction,
  sessionId: string,
  message: SessionMessage,
): Promise<PostAgentUserMessageResult> {
  await lockSessionIn(tx, sessionId);
  return postIn(tx, sessionId, message);
}

export interface QuestionReply {
  /** The seq of the question's event. */
  questionSeq: number;
  source: AgentSessionQuestionAnswer['source'];
  /** The options picked, by id. */
  optionIds?: readonly string[];
  /** The written answer, or the written part of one. */
  text?: string;
  locale?: Locale;
}

/**
 * Answer the question the conversation waits for. Of several answers to one
 * question the first is accepted; `AgentSessionQuestionClosedError` refuses the
 * others, and an answer to a question a message has closed.
 */
export async function answerQuestion(
  principal: OwnerPrincipal,
  sessionId: string,
  reply: QuestionReply,
): Promise<PostAgentUserMessageResult> {
  await authorizeTurn(principal);
  return withSessionTransaction(principal, (tx) => answerQuestionIn(tx, sessionId, reply));
}

export async function answerQuestionIn(
  tx: OwnerTransaction,
  sessionId: string,
  reply: QuestionReply,
): Promise<PostAgentUserMessageResult> {
  const { locale } = await lockSessionIn(tx, sessionId);
  const { questionSeq, source } = reply;
  const { rows } = await tx.db.query<{ data: AskedQuestion }>(
    `SELECT data FROM agent_session_events
      WHERE session_id = $1 AND seq = $2 AND type = 'user_question'`,
    [sessionId, questionSeq],
  );
  if (!rows[0]) throw new AgentSessionQuestionClosedError(sessionId, questionSeq);
  const { text, optionIds } = replyTo(rows[0].data, reply, reply.locale ?? locale ?? defaultLocale);
  return postIn(
    tx,
    sessionId,
    {
      text,
      ...(reply.locale ? { locale: reply.locale } : {}),
      questionAnswer: { questionSeq, source, ...(optionIds.length ? { optionIds } : {}) },
    },
    { answersQuestionSeq: questionSeq },
  );
}

/** What `ask_user` recorded of its question. */
interface AskedQuestion {
  options?: { id: string; label: string }[];
  multiSelect?: boolean;
}

/** The reply as a message, worded as the answer form words it, and its picks in the question's order. */
function replyTo(
  { options = [], multiSelect = false }: AskedQuestion,
  { source, optionIds: picked = [], text = '' }: QuestionReply,
  locale: string,
): { text: string; optionIds: string[] } {
  const written = text.trim();
  const optionIds = options
    .map(({ id }) => id)
    .filter((id) => !isFreeTextOption(id) && picked.includes(id));
  if (!picked.every((id) => optionIds.includes(id))) {
    throw new InvalidAnswerError('the question has no such option');
  }
  if (!written && optionIds.length === 0) throw new InvalidAnswerError('the answer is empty');
  if (Boolean(written) !== (source === 'free_text')) {
    throw new InvalidAnswerError('a written answer, and only that, is free text');
  }
  if ((!multiSelect || source === 'auto_confirm') && optionIds.length + (written ? 1 : 0) > 1) {
    throw new InvalidAnswerError('the question takes one answer');
  }
  return {
    text: formAnswerText({
      mode: options.length === 0 ? 'open' : multiSelect ? 'multi' : 'single',
      options,
      picks: { picked: optionIds, otherPicked: written !== '' },
      otherText: written,
      openText: written,
      t: createWorkbenchTranslator(locale),
    }),
    optionIds,
  };
}

/** Ask the run to stop; asking again changes nothing. The runner ends it. */
export function cancelSession(principal: OwnerPrincipal, sessionId: string): Promise<void> {
  return withSessionTransaction(principal, (tx) => cancelSessionIn(tx, sessionId));
}

export async function cancelSessionIn(tx: OwnerTransaction, sessionId: string): Promise<void> {
  const { status } = await lockSessionIn(tx, sessionId);
  if (status !== 'queued' && status !== 'running') throw new SessionNotActiveError(status);
  await agentSessionStoreIn(tx.db).requestCancel(sessionId);
}

/** Give the conversation a title of the owner's, or none; answers the title it has now. */
export function renameSession(
  principal: OwnerPrincipal,
  sessionId: string,
  title: string | null,
): Promise<string | null> {
  return withSessionTransaction(principal, (tx) => renameSessionIn(tx, sessionId, title));
}

export async function renameSessionIn(
  tx: OwnerTransaction,
  sessionId: string,
  title: string | null,
): Promise<string | null> {
  await lockSessionIn(tx, sessionId);
  const store = agentSessionStoreIn(tx.db);
  const meta = await store.setManualSessionTitle(sessionId, tx.actor.ownerId, title);
  return meta?.title ?? null;
}

/** Take the conversation out of every list. A run still going ends at its next heartbeat. */
export function deleteSession(principal: OwnerPrincipal, sessionId: string): Promise<void> {
  return withSessionTransaction(principal, (tx) => deleteSessionIn(tx, sessionId));
}

export async function deleteSessionIn(tx: OwnerTransaction, sessionId: string): Promise<void> {
  await lockSessionIn(tx, sessionId);
  await agentSessionStoreIn(tx.db).softDeleteSession(sessionId, tx.actor.ownerId);
}

/**
 * Lock the owner's conversation, or refuse one the owner does not have. Every
 * command on a conversation starts with it. Attaching a material first would
 * take a weaker lock on the row, and two messages with materials would then
 * each wait for the other's.
 */
async function lockSessionIn(tx: OwnerTransaction, sessionId: string) {
  if (isPBLRoleSession(sessionId)) throw new SessionNotFoundError();
  const { rows } = await tx.db.query<{
    status: AgentSessionMeta['status'];
    locale: string | null;
  }>(
    `SELECT status, locale FROM agent_sessions
      WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL FOR UPDATE`,
    [sessionId, tx.actor.ownerId],
  );
  if (!rows[0]) throw new SessionNotFoundError();
  return rows[0];
}

/** Attach the message's materials and post it, on a conversation this transaction holds. */
async function postIn(
  tx: OwnerTransaction,
  sessionId: string,
  { text, materialIds = [], elementRefs, courseRefs, locale, questionAnswer }: SessionMessage,
  options: PostAgentUserMessageOptions = {},
): Promise<PostAgentUserMessageResult> {
  const materials = materialIds.length
    ? await bindOwnerMaterialsIn(tx.db, sessionId, tx.actor.ownerId, materialIds)
    : [];
  const posted = await agentSessionStoreIn(tx.db).postUserMessage(
    sessionId,
    {
      text,
      ...(materials.length ? { materials } : {}),
      ...(elementRefs?.length ? { elementRefs: [...elementRefs] } : {}),
      ...(courseRefs?.length ? { courseRefs: [...courseRefs] } : {}),
      ...(locale ? { locale } : {}),
      ...(questionAnswer ? { questionAnswer } : {}),
    },
    options,
  );
  if (text) titleAfterCommit(tx, sessionId);
  return posted;
}

function titleAfterCommit(tx: OwnerTransaction, sessionId: string): void {
  tx.afterCommit(() => scheduleConversationTitle(sessionId, tx.actor.ownerId));
}
