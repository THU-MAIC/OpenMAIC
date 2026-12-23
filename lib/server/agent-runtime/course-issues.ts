import { collectCourseIssues, type CourseIssue, type CourseIssueScene } from '@openmaic/dsl';

import type { ResolvedCapabilityMap } from './capability-tools';

/** What the derivation asks of the workspace: whether it can synthesize narration. */
export type CourseIssueCapabilities = Pick<ResolvedCapabilityMap, 'isAvailable'>;

/**
 * The course's current problems as the server sees its saved document: the
 * one derivation behind both the editor's issues list
 * (`GET /api/stages/[id]/issues`) and the agent's `list_course_issues`
 * (RFC #1899), so a cause fixed for one is gone for the other.
 *
 * What the server cannot see is said, not guessed: narration a browser may
 * still hold on the owner's device is listed and marked
 * `evidence: 'local-audio-unchecked'`. The editor checks that device and
 * leaves out what still plays there; the tool says "possibly local audio".
 * An interactive page's runtime errors are not listed here: where the
 * deployment checks interactive pages, generate_scene and patch_stage report
 * them when they write the page.
 */
export function collectServerCourseIssues(
  scenes: readonly CourseIssueScene[],
  capabilities?: CourseIssueCapabilities,
): CourseIssue[] {
  return collectCourseIssues(
    { scenes },
    // A workspace that cannot synthesize narration does not report its absence.
    capabilities ? { narrationEnabled: capabilities.isAvailable('tts') } : {},
  );
}
