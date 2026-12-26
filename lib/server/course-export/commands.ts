/**
 * The commands of a course export. The job is a row of the render queue
 * (`../render-queue/`); the export itself is `./runner.ts`.
 */
import { DocumentNotFoundError } from '@openmaic/storage';

import { classroomPageUrl } from '@/lib/classroom/scene-deep-link';
import { CLASSROOM_ZIP_EXTENSION } from '@/lib/export/classroom-zip-types';
import { findAcceptedCommand, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { configuredAppOrigin } from '@/lib/server/app-origin';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { admitJob, jobCommands } from '@/lib/server/render-queue/commands';
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import { renderQueuePersistence } from '@/lib/server/render-queue/store';
import type { AppScene, Stage } from '@/lib/types/stage';
import type { ExportFormat, StartExportBody } from '@/runtime/contract/schema/exports';

import { wakeCourseExportRunner } from './runner';
import { buildScriptFileName } from './script';

/** The course as it was when its export was asked for. */
export interface ExportSource {
  stage: Stage;
  scenes: AppScene[];
}

/** What Windows takes for a device, also with an extension. */
const DEVICE = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?=\s*(?:\.|$))/i;

/** A name every file system takes: without what one forbids, and within 255 bytes. */
const baseName = (courseName: string) =>
  [...courseName.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_').replace(DEVICE, '_$&')]
    .slice(0, 60)
    .join('') || 'classroom';

const FILE_NAME: Record<ExportFormat, (courseName: string) => string> = {
  'course-package': (name) => `${baseName(name)}${CLASSROOM_ZIP_EXTENSION}`,
  pptx: (name) => `${baseName(name)}.pptx`,
  'resource-pack': (name) => `${baseName(name)}.zip`,
  html: (name) => `${baseName(name)}.html`,
  'script-md': (name) => buildScriptFileName(baseName(name), 'md'),
  'script-docx': (name) => buildScriptFileName(baseName(name), 'docx'),
};

export const courseExports = jobCommands('export', 'export', () => wakeCourseExportRunner());

export async function startExportOnce(
  principal: OwnerPrincipal,
  key: string,
  courseId: string,
  body: StartExportBody,
): Promise<AcceptedCommand> {
  const { ownerId } = principal;
  const { pool } = await renderQueuePersistence();
  const command = { action: 'start', target: courseId, key, request: body };
  // A repeat is answered as it was, also when the course is gone by now.
  const earlier = await findAcceptedCommand(pool, ownerId, { type: 'export', ...command });
  if (earlier) return earlier;

  await authorizeCourseRead(pool, principal, courseId);
  const document = await (await getOwnerScopedDocumentStore(principal)).loadDocument(courseId);
  if (!document) throw new DocumentNotFoundError(courseId, 'the course was deleted');
  const { stage, scenes } = document;
  const source: ExportSource = { stage, scenes };
  const origin = configuredAppOrigin();
  const options = {
    ...(origin ? { classroomUrl: classroomPageUrl(origin, courseId) } : {}),
    ...body,
    courseId,
    name: FILE_NAME[body.format](stage.name),
  };
  return courseExports.once(principal, command, async (tx) => {
    const id = await admitJob(tx, 'export', options, renderQueueConfig(), { source });
    tx.afterCommit(wakeCourseExportRunner);
    return id;
  });
}
