import { collectCourseIssues, type CourseIssue } from '@openmaic/dsl';

import type { Scene } from '@/lib/types/stage';

/**
 * What `GET /api/stages/[id]/issues` answers for a course: the derivation the
 * route and the agent's `list_course_issues` share, run over the saved
 * document with narration inspected and no knowledge of any device. Test
 * doubles of `fetchCourseIssues` call it with the document they want the
 * server to hold.
 */
export function courseIssuesAsTheServerListsThem(scenes: readonly Scene[]): CourseIssue[] {
  return collectCourseIssues({
    scenes: [...scenes].sort((left, right) => left.order - right.order),
  });
}
