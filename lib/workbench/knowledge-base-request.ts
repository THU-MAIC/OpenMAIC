/**
 * The way to the knowledge base from code that is not part of the workspace
 * shell's React tree: the URL for a plain link, and an event for a caller that
 * is already inside the workspace.
 */
import { WORKSPACE_LIBRARY_VIEW, WORKSPACE_VIEW_PARAM } from '@/lib/workbench/workspace-panes';

/** The workspace route, opened on the knowledge base. */
export function knowledgeBaseHref(): string {
  return `/workspace?${WORKSPACE_VIEW_PARAM}=${WORKSPACE_LIBRARY_VIEW}`;
}

/**
 * Asks the workspace to open its knowledge base.
 *
 * For a caller inside a slide (a failed media element's notice) that has no
 * `openView` of the shell to call. The shell listens and opens the view itself,
 * so the editor around the slide is not reloaded. `auth-change` and
 * `VOICE_PROFILES_CHANGED` are read the same way: a window event is the one
 * channel that crosses from a rendered scene out to the shell.
 */
export const KNOWLEDGE_BASE_REQUEST_EVENT = 'openmaic:open-knowledge-base';

export function requestKnowledgeBase(): void {
  window.dispatchEvent(new Event(KNOWLEDGE_BASE_REQUEST_EVENT));
}
