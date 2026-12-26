/**
 * Lazy conversation creation: the session is born from the first message.
 *
 * Nothing is created when a course is opened: the middle column shows an empty
 * composer, and THIS runs when the user sends something. One command creates
 * the conversation with that message and starts the agent, so the message text
 * also names the conversation: by what was asked in it, not by whatever course
 * happened to be on screen.
 *
 * With a course to be about (`courseId`: the course the composer named when it
 * opened, still named at send) the conversation works on that course. Without
 * one it is an ordinary new conversation, as the home composer starts it, and
 * element refs have no place in it.
 */
import type { CourseRef } from './course-refs';
import type { ElementRef } from './element-refs';
import { workbenchSessions, type MessageCommand } from './session-client';
import type { WorkbenchMaterial } from './session-store';

export interface FirstMessageResult {
  readonly sessionId: string;
  readonly elementRefsAccepted: boolean;
}

export async function startConversationWithFirstMessage({
  courseId,
  elementRefs = [],
  onCreated,
  ...message
}: {
  readonly courseId?: string;
  readonly text: string;
  readonly command?: MessageCommand;
  readonly materials?: readonly WorkbenchMaterial[];
  readonly elementRefs?: readonly ElementRef[];
  readonly courseRefs?: readonly CourseRef[];
  /**
   * The session exists: lets the caller tell this conversation from any other
   * it may be shown meanwhile.
   */
  readonly onCreated?: (sessionId: string) => void;
}): Promise<FirstMessageResult> {
  const sessionId = await workbenchSessions.createSession({
    ...message,
    ...(courseId ? { courseId, elementRefs } : {}),
  });
  onCreated?.(sessionId);
  return { sessionId, elementRefsAccepted: courseId !== undefined || elementRefs.length === 0 };
}
