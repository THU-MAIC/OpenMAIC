/**
 * The saver of each course this tab opened. Opening a course again puts a new
 * one in its place; the one before keeps the changes it still has to send.
 */
import type { CourseSaver } from './course-saver';

const savers = new Map<string, CourseSaver>();

export function courseSaver(stageId: string): CourseSaver | undefined {
  return savers.get(stageId);
}

/** The course was read whole, and this saver starts from what was read. */
export function setCourseSaver(saver: CourseSaver): void {
  savers.set(saver.stageId, saver);
}

/** @internal Test-only: forget every opened course. */
export function resetCourseSaversForTests(): void {
  savers.clear();
}
