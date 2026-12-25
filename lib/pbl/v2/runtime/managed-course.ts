import { registerRuntimeStorageResetHook } from '@/lib/runtime/config';

// A server handoff covers every project sharing this learner's course log.
// Remember the decision only for this page and account. The server still
// fences legacy writes from other tabs and requests already in flight.
const modes = new Map<string, symbol | 'managed'>();
const clearModes = () => modes.clear();
registerRuntimeStorageResetHook(clearModes);
if (typeof window !== 'undefined') window.addEventListener?.('auth-change', clearModes);

export function markGuidedCourseManaged(courseId: string): void {
  modes.set(courseId, 'managed');
}

export function isGuidedCourseManaged(courseId: string): boolean {
  return modes.get(courseId) === 'managed';
}

/** Only an explicit pre-handoff history conflict allows browser-owned progress. */
export function markLegacyGuidedCourse(courseId: string): boolean {
  if (isGuidedCourseManaged(courseId)) return false;
  if (!modes.has(courseId)) modes.set(courseId, Symbol());
  return true;
}

/** Pending browser work must still refer to the same fallback after an account switch. */
export function legacyCourseToken(courseId: string): symbol | undefined {
  const mode = modes.get(courseId);
  return typeof mode === 'symbol' ? mode : undefined;
}
