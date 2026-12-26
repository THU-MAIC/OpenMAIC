/**
 * How the pane asks again for a course that is not there. A course is saved
 * before anything links to it, so this only bridges a brief hiccup, and a link
 * to a deleted course says so in about 7 seconds.
 */
export const PANE_AVAILABILITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

export function paneAvailabilityRetryDelay(attempt: number): number | null {
  return PANE_AVAILABILITY_RETRY_DELAYS_MS[attempt] ?? null;
}

export type ClassroomSurfaceView = 'loading' | 'not-found' | 'error' | 'stage';

/**
 * Keep terminal load states ahead of the pane's stale-stage loading guard.
 * After bounded probing, an absent or unavailable classroom has no matching
 * stage by definition; letting that mismatch win would leave the pane spinning.
 */
export function resolveClassroomSurfaceView({
  variant,
  loading,
  error,
  notFound,
  loadedClassroomId,
  classroomId,
}: {
  variant: 'page' | 'pane';
  loading: boolean;
  error: string | null;
  notFound: boolean;
  loadedClassroomId: string | null;
  classroomId: string;
}): ClassroomSurfaceView {
  if (loading || (variant === 'pane' && !error && !notFound && loadedClassroomId !== classroomId)) {
    return 'loading';
  }
  if (notFound) return 'not-found';
  if (error) return 'error';
  return 'stage';
}
