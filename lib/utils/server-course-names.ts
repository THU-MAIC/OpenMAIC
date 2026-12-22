/**
 * Per course, the name this browser last knew the server to hold: the base of a
 * three-way merge. While the name on screen still equals it, nobody renamed the
 * course here, so another name on the server is a rename made elsewhere (the
 * course library, an agent, another device). The page takes that name, and a
 * save of the course must not put the old one back. A name on screen that
 * differs from it is this browser's own edit.
 *
 * Recorded when the course is read, when a server name is taken, and after a
 * save that wrote the name on screen. Held in memory per tab.
 */
const serverNames = new Map<string, string>();

export function recordServerCourseName(stageId: string, name: string): void {
  serverNames.set(stageId, name);
}

export function serverCourseNameOf(stageId: string): string | undefined {
  return serverNames.get(stageId);
}

/**
 * The name a save writes, given the one `stored` on the server now. The course
 * may have been renamed since this page last heard of it.
 */
export function courseNameToSave(
  stageId: string,
  shown: string,
  stored: string | undefined,
): string {
  return stored !== undefined && serverNames.get(stageId) === shown ? stored : shown;
}
