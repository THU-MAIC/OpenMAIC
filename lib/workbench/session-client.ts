/**
 * The workbench conversations as the browser calls them: the list and the
 * commands of the `sessions` of the Runtime contract, which the web server
 * forwards under `/api/v1`.
 *
 * A message whose answer never came may have been delivered. Its text goes back
 * to the composer, and sending the same again is the same intent: it goes out
 * under the key it had, so it is not delivered twice.
 */
import i18n from 'i18next';

import {
  createRuntimeClient,
  RuntimeApiError,
  type CommandReceipt,
  type CreateSessionBody,
  type SessionListItem,
  type SessionSnapshot,
  type SessionStatus,
} from '@/runtime/contract/generated/sdk';
import { errorText } from '@/lib/i18n/error-text';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { createLogger } from '@/lib/logger';
import { newCommandId } from '@/lib/utils/command-id';
import { isAnswerLost, sendCommand } from '@/lib/utils/runtime-command';
import type { CourseRef } from './course-refs';
import type { ElementRef } from './element-refs';
import { newestFirst, type ProHomeSessionItem } from './pro-home-data';
import type { QuestionAnswer } from './question-answer';

const log = createLogger('SessionClient');

/** The most a page of the list may hold: the list is always read whole. */
const SESSIONS_PER_PAGE = 200;
const LIST_TIMEOUT_MS = 15_000;

/** How long sending the same message again counts as trying the lost one again. */
const RESUME_WITHIN_MS = 5 * 60_000;

/** What makes sending a message again the same command: its key, and the body it had. */
export interface MessageCommand {
  readonly key: string;
  readonly locale: string | undefined;
}

export const newMessageCommand = (): MessageCommand => ({
  key: newCommandId('message'),
  locale: supportedLocaleOf(i18n.language),
});

export interface OutgoingMessage {
  /** Given by a sender that keeps what did not go, to send it again itself. */
  readonly command?: MessageCommand;
  readonly text: string;
  readonly materials?: readonly { readonly materialId: string }[];
  readonly courseRefs?: readonly CourseRef[];
  readonly elementRefs?: readonly ElementRef[];
}

export interface NewConversation extends OutgoingMessage {
  readonly skill?: string;
  /** The course it is about. Element references need one. */
  readonly courseId?: string;
}

/** Whether the question was answered, or closed by a message, before this answer. */
export const isQuestionClosed = (error: unknown): boolean =>
  error instanceof RuntimeApiError && error.code === 'QUESTION_CLOSED';

/**
 * What the user is told of a command that did not go through: by the code of
 * the refusal, or `fallbackKey`. The server's own text goes to the console.
 */
export function commandFailureText(
  error: unknown,
  t: Parameters<typeof errorText>[0],
  fallbackKey: string,
): string {
  return errorText(t, commandFailureCode(error), fallbackKey);
}

/** The code of the refusal, if there was one. The error goes to the console. */
export function commandFailureCode(error: unknown): string | undefined {
  const code = error instanceof RuntimeApiError ? error.code : undefined;
  log.warn(`A command of the conversation failed (${code ?? 'no answer'}):`, error);
  return code;
}

export const isUnknownSkill = (error: unknown): boolean =>
  error instanceof RuntimeApiError && error.code === 'UNKNOWN_SKILL';

/** The body of a message, naming only what it has. */
function bodyOf({
  text,
  materials,
  courseRefs,
  elementRefs,
  command,
}: OutgoingMessage): CreateSessionBody {
  // The language of the interface, for the wording of what the message carries.
  const locale = command ? command.locale : supportedLocaleOf(i18n.language);
  return {
    text,
    ...(materials?.length ? { materialIds: materials.map(({ materialId }) => materialId) } : {}),
    ...(courseRefs?.length ? { courseRefs: [...courseRefs] } : {}),
    ...(elementRefs?.length ? { elementRefs: [...elementRefs] } : {}),
    ...(locale ? { locale } : {}),
  };
}

const rowOf = (session: SessionListItem): ProHomeSessionItem => ({
  id: session.id,
  stageId: session.courseId,
  prompt: session.prompt,
  title: session.title,
  status: session.status,
  existingCourse: session.existingCourse,
  ...(session.awaitingAnswer ? { awaitingAnswer: true } : {}),
  createdAt: session.createdAt,
  updatedAt: session.activityAt,
});

/** The client over `fetchImpl`. A refusal is the SDK's `RuntimeApiError`. */
export function createSessionClient(fetchImpl: typeof fetch) {
  // No token: the web server resolves the owner from the page's own identity.
  const runtime = createRuntimeClient({ baseUrl: '/api', fetch: fetchImpl });
  /** The last message without an answer, by conversation ('' for a new one). */
  const unanswered = new Map<string, { said: string; key: string; at: number }>();

  async function say(
    kind: string,
    sessionId: string,
    body: object,
    send: (idempotencyKey: string) => Promise<CommandReceipt>,
    command?: MessageCommand,
  ): Promise<CommandReceipt> {
    if (command) return sendCommand(kind, send, command.key);
    const said = JSON.stringify([kind, body]);
    const lost = unanswered.get(sessionId);
    const again = lost?.said === said && Date.now() - lost.at < RESUME_WITHIN_MS;
    const key = again ? lost.key : newCommandId(kind);
    unanswered.delete(sessionId);
    try {
      return await sendCommand(kind, send, key);
    } catch (error) {
      if (isAnswerLost(error)) unanswered.set(sessionId, { said, key, at: Date.now() });
      throw error;
    }
  }

  return {
    /** Every conversation of the owner, the last active first. */
    async listSessions(): Promise<ProHomeSessionItem[]> {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
      // By id: one that moves up while the pages are read is on two of them.
      const rows = new Map<string, ProHomeSessionItem>();
      try {
        let cursor: string | undefined;
        do {
          const page = await runtime.listSessions(
            { limit: SESSIONS_PER_PAGE, cursor },
            { signal: controller.signal },
          );
          for (const session of page.sessions) {
            if (!rows.has(session.id)) rows.set(session.id, rowOf(session));
          }
          cursor = page.nextCursor;
        } while (cursor !== undefined);
      } finally {
        clearTimeout(timeout);
      }
      return newestFirst([...rows.values()]);
    },

    /** Start a conversation with its first message; answers its id. */
    async createSession({ skill, courseId, ...message }: NewConversation): Promise<string> {
      const body: CreateSessionBody = {
        ...bodyOf(message),
        ...(skill ? { skill } : {}),
        ...(courseId ? { courseId } : {}),
      };
      const receipt = await say(
        'create-session',
        '',
        body,
        (idempotencyKey) => runtime.createSession({ idempotencyKey, body }),
        message.command,
      );
      return receipt.resource.id;
    },

    sendMessage(id: string, message: OutgoingMessage): Promise<CommandReceipt> {
      const body = bodyOf(message);
      return say(
        'send-message',
        id,
        body,
        (idempotencyKey) => runtime.sendSessionMessage({ id, idempotencyKey, body }),
        message.command,
      );
    },

    /** Answer the open question. `isQuestionClosed` tells the refusal of all but the first. */
    answerQuestion(
      id: string,
      { questionSeq, source, optionIds, written }: QuestionAnswer,
      command?: MessageCommand,
    ): Promise<CommandReceipt> {
      const body = {
        questionSeq,
        source,
        ...(optionIds?.length ? { optionIds } : {}),
        ...(written ? { text: written } : {}),
      };
      return say(
        'answer-question',
        id,
        body,
        (idempotencyKey) => runtime.answerSessionQuestion({ id, idempotencyKey, body }),
        command,
      );
    },

    /**
     * Ask the agent to stop; it ends through the event stream. Answers how the
     * conversation ended when nothing was running any more, and null otherwise.
     */
    async cancelSession(id: string): Promise<SessionStatus | null> {
      try {
        await sendCommand('cancel-session', (idempotencyKey) =>
          runtime.cancelSession({ id, idempotencyKey }),
        );
        return null;
      } catch (error) {
        if (!(error instanceof RuntimeApiError) || error.code !== 'SESSION_NOT_ACTIVE') throw error;
        const { status } = await runtime.getSessionSnapshot({ id });
        // Started again meanwhile: nothing was asked to stop.
        if (status === 'queued' || status === 'running') throw error;
        return status;
      }
    },

    /** The conversation as it is now: what it is called, its course, how it stands. */
    getSnapshot(id: string): Promise<SessionSnapshot> {
      return runtime.getSessionSnapshot({ id });
    },

    /** Whether its message waits because every worker of the deployment is busy. */
    async isWaitingForWorker(id: string): Promise<boolean> {
      return (await runtime.getSessionSnapshot({ id })).queueWait;
    },

    /** Give a conversation a title, or none with `null`: it is then named by its prompt. */
    async renameSession(id: string, title: string | null): Promise<void> {
      await sendCommand('rename-session', (idempotencyKey) =>
        runtime.renameSession({ id, idempotencyKey, body: { title } }),
      );
    },

    /** Remove a conversation. One that is gone already counts as removed. */
    async deleteSession(id: string): Promise<void> {
      try {
        await sendCommand('delete-session', (idempotencyKey) =>
          runtime.deleteSession({ id, idempotencyKey }),
        );
      } catch (error) {
        if (!(error instanceof RuntimeApiError) || error.code !== 'NOT_FOUND') throw error;
      }
    },
  };
}

/** The conversations of whoever has this page open. */
export const workbenchSessions = createSessionClient((url, init) =>
  fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
);
