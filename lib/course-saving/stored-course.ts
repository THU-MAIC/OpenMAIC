/**
 * Courses this tab writes without having them on screen: one added with its
 * content, and a change to one on the server, such as the address of a picture
 * that was stored after the user left.
 */
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { getDocumentStore } from '@/lib/document-store/store';
import type { Scene } from '@/lib/types/stage';
import { isStageDeleted } from '@/lib/utils/deleted-stages';
import { requestDeadline, sendCommand } from '@/lib/utils/runtime-command';
import { createRuntimeClient, type AddCourseBody } from '@/runtime/contract/generated/sdk';

import { copyOf, planCourseEdit, type CourseContent } from './course-edit-plan';
import { savingFetch } from './course-saver';

/** Makes its change in place, and answers whether it changed anything. */
export type CourseChange = (content: { stage: CourseContent['stage']; scenes: Scene[] }) => boolean;

export interface StoredCourses {
  /**
   * Add a course with its content. Refused with the code `COURSE_EXISTS`,
   * `COURSE_DELETED` or `COURSE_ID_TAKEN` when its id was used before.
   */
  add(document: AppDocument): Promise<void>;
  /**
   * Read the course, let `change` make its change, and save the fields that
   * came to differ. False when there was nothing to change, or the course is
   * gone.
   */
  change(stageId: string, change: CourseChange): Promise<boolean>;
}

export function storedCoursesOver(server: {
  fetch: typeof fetch;
  loadDocument(stageId: string): Promise<AppDocument | null>;
}): StoredCourses {
  const runtime = createRuntimeClient({ baseUrl: '/api', fetch: server.fetch });
  return {
    async add(document) {
      const { id } = document.stage;
      const body = document as unknown as AddCourseBody;
      await sendCommand('add-course', (idempotencyKey) =>
        runtime.addCourse({ id, idempotencyKey, body }, { signal: requestDeadline(body) }),
      );
    },

    async change(stageId, change) {
      const stored = await server.loadDocument(stageId);
      if (!stored) return false;
      const before = { stage: stored.stage, scenes: stored.scenes as Scene[] };
      const content = structuredClone(before);
      if (!change(content)) return false;
      const plan = planCourseEdit(copyOf(before), content, {
        pages: new Set(content.scenes.map(({ id }) => id)),
        structure: false,
        stage: true,
        outline: false,
      });
      if (isStageDeleted(stageId)) return false;
      if (plan) {
        const signal = requestDeadline(plan.body);
        await runtime.editCourse({ id: stageId, body: plan.body }, { signal });
      }
      return true;
    },
  };
}

/** Those of whoever has this page open. */
export const storedCourses = storedCoursesOver({
  fetch: savingFetch,
  loadDocument: (stageId) =>
    getDocumentStore().loadDocument(stageId) as Promise<AppDocument | null>,
});
