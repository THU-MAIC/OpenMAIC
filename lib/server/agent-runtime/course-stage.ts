import { createHash } from 'node:crypto';

import { classroomPageUrl } from '@/lib/classroom/scene-deep-link';

export const DELETED_COURSE_MESSAGE =
  'The user deleted this course. Stop working on it. Do not recreate or replace it unless the user explicitly asks.';

/** Model-visible wording shared by every course-scoped tool schema. */
export const COURSE_STAGE_ID_DESCRIPTION =
  'Target stage id obtained from create_stage or list_folder_stages.';

/**
 * Deterministic stage id for one create-style tool call.
 *
 * A replay of the same durable call reuses its stage while a genuinely new
 * call gets a new id. `create_stage` uses this seam before the owner-bound
 * DocumentStore claims the document.
 */
export function stageIdForCall(sessionId: string, callId: string): string {
  const digest = createHash('sha256').update(`${sessionId}:${callId}`, 'utf-8').digest('base64url');
  return `stage-${digest.slice(0, 10)}`;
}

/** Deterministic folder id for one replayable create_folder call. */
export function folderIdForCall(sessionId: string, callId: string): string {
  const digest = createHash('sha256')
    .update(`folder:${sessionId}:${callId}`, 'utf-8')
    .digest('base64url');
  return `folder-${digest.slice(0, 10)}`;
}

// A background run has no browser request. Only use the operator's public origin.
function classroomOrigin(): string {
  const configured = process.env.OPENMAIC_APP_ORIGIN?.trim();
  if (!configured) return '';
  try {
    const url = new URL(configured);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}

/** The address of a course, for the agent to link to it with: every tool that names a course gives it. */
export function courseUrl(stageId: string): string {
  return classroomPageUrl(classroomOrigin(), stageId);
}
