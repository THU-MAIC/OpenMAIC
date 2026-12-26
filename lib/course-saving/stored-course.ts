/**
 * A change this tab makes to a course on the server without having it on
 * screen, such as the address of a picture that was stored after the user left.
 */
import { getDocumentStore } from '@/lib/document-store/store';
import type { Scene } from '@/lib/types/stage';
import { isStageDeleted } from '@/lib/utils/deleted-stages';

import type { CourseContent } from './course-edit-plan';
import { CourseSaver } from './course-saver';

/**
 * Read the course, let `change` make its change in place, and save what came
 * of it. `change` answers whether it changed anything. False when there was
 * nothing to change, or the course is gone.
 */
export async function changeStoredCourse(
  stageId: string,
  change: (content: { stage: CourseContent['stage']; scenes: Scene[] }) => boolean,
): Promise<boolean> {
  const stored = await getDocumentStore().loadDocument(stageId);
  if (!stored) return false;
  const before = { stage: stored.stage, scenes: stored.scenes as Scene[] };
  const content = structuredClone(before);
  if (!change(content)) return false;
  return new CourseSaver(stageId, before).save(
    () => content,
    {
      pages: new Set(content.scenes.map((scene) => scene.id)),
      structure: false,
      stage: true,
      outline: false,
    },
    () => isStageDeleted(stageId),
  );
}
