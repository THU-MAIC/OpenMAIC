import type { CourseIssue } from '@openmaic/dsl';

/**
 * Upper bound for one read. The page's origin also carries held event streams
 * (the chat, owner events, the owner's notifications), and a browser queues a
 * request forever when they hold every connection (see `withReadTimeout` in
 * `lib/workbench/stage-freshness.ts`); a read that never ends would leave the
 * list waiting instead of saying it could not be read.
 */
const READ_TIMEOUT_MS = 15_000;

/**
 * The course's issues as the server derives them from the saved document
 * (`GET /api/stages/[id]/issues`). Rejects when they could not be read.
 */
export async function fetchCourseIssues(
  stageId: string,
  signal?: AbortSignal,
): Promise<CourseIssue[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort);
  try {
    const response = await fetch(`/api/stages/${encodeURIComponent(stageId)}/issues`, {
      credentials: 'include',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Course issues could not be read: ${response.status}`);
    const body = (await response.json()) as { issues: CourseIssue[] };
    if (!Array.isArray(body.issues)) throw new Error('Course issues answer is malformed');
    return body.issues;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
