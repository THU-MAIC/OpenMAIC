import type { PblSessionState } from './domain/orchestration/types';

/** A saved journey selects the learner-facing character; session and tool ownership use the execution role. */
export function learnerFacingRole<R extends string>(
  role: R,
  journey: PblSessionState['journey'],
): R | 'mentor' {
  return journey === 'four-stage' && role === 'discussion' ? 'mentor' : role;
}
