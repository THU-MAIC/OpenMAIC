/** What a save of a course sends, over the stage store. */
import { applyKnownMediaAllocations } from '@/lib/media/reconcile-scene-media';
import { useStageStore } from '@/lib/store/stage';

import type { CourseContent } from './course-edit-plan';
import type { CourseSaver } from './course-saver';
import { courseSaver } from './savers';

/**
 * The course now: what is on screen while it is open in this saver, what it held
 * when it was left, else `given`, what the caller holds of it. With the media
 * stored meanwhile in its place.
 */
export function currentContent(saver: CourseSaver, given: CourseContent): CourseContent {
  const { stageId } = saver;
  const { stage, scenes, outlines, generationComplete } = useStageStore.getState();
  const isOpen = stage?.id === stageId && courseSaver(stageId) === saver;
  const content =
    saver.left ?? (isOpen ? { stage, scenes, outline: { outlines, generationComplete } } : given);
  const applied = applyKnownMediaAllocations(stageId, content.stage, content.scenes);
  if (!applied) return content;
  return { ...content, stage: applied.stage ?? content.stage, scenes: applied.scenes };
}
