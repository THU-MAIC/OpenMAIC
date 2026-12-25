/**
 * How a page's request to a route that calls a service says which course it is
 * for (`lib/server/service-calls/request.ts` tells the host's hook).
 */
export const COURSE_HEADER = 'x-openmaic-course-id';

/** The header that names `courseId`; none outside a course. */
export function courseHeader(courseId: string | null | undefined): Record<string, string> {
  return courseId ? { [COURSE_HEADER]: encodeURIComponent(courseId) } : {};
}

/** The course a request says it is for. Nothing has checked that its owner may open it. */
export function courseNamedBy(headers: Headers): string | undefined {
  try {
    return decodeURIComponent(headers.get(COURSE_HEADER) ?? '') || undefined;
  } catch {
    return undefined;
  }
}
