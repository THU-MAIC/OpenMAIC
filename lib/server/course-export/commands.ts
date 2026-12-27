/**
 * The commands of a course export. The job is a row of the render queue
 * (`../render-queue/`); the export itself is `./runner.ts`.
 */
import { randomUUID } from 'node:crypto';

import { DocumentNotFoundError } from '@openmaic/storage';

import { classroomPageUrl } from '@/lib/classroom/scene-deep-link';
import { CLASSROOM_ZIP_EXTENSION } from '@/lib/export/classroom-zip-types';
import { findAcceptedCommand, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { configuredAppOrigin } from '@/lib/server/app-origin';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import { admitExport, asksAboutExports } from '@/lib/server/generation-run-hooks/export';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { hasRenderQueueStorage } from '@/lib/server/render-queue/bytes';
import { getRenderServiceCapability } from '@/lib/server/render-service';
import { wakeRenderQueueRunner } from '@/lib/server/render-queue/runner';
import { RenderCommandError, admitJob, jobCommands } from '@/lib/server/render-queue/commands';
import { renderQueueConfig } from '@/lib/server/render-queue/config';
import { checkRenderLimits, renderQueuePersistence } from '@/lib/server/render-queue/store';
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
  video: (name) => `${baseName(name)}.mp4`,
  'video-project': (name) => `${baseName(name)}-video.zip`,
  'subtitles-srt': (name) => `${baseName(name)}.srt`,
  'subtitles-vtt': (name) => `${baseName(name)}.vtt`,
  pptx: (name) => `${baseName(name)}.pptx`,
  'resource-pack': (name) => `${baseName(name)}.zip`,
  html: (name) => `${baseName(name)}.html`,
  'script-md': (name) => buildScriptFileName(baseName(name), 'md'),
  'script-docx': (name) => buildScriptFileName(baseName(name), 'docx'),
};

export const courseExports = jobCommands('export', 'export', () => {
  wakeCourseExportRunner();
  wakeRenderQueueRunner();
});

export async function startExportOnce(
  principal: OwnerPrincipal,
  key: string,
  courseId: string,
  body: StartExportBody,
  headers: Headers,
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
  const video = body.format === 'video' || body.format === 'video-project';
  // Its address may be set without the service running, as Docker Compose does.
  const remote =
    (video || body.format.startsWith('subtitles-')) &&
    Boolean((await getRenderServiceCapability()).video);
  if (video && !remote) throw new RenderCommandError('RENDER_UNAVAILABLE');
  const origin = configuredAppOrigin();
  const options = {
    ...(origin ? { classroomUrl: classroomPageUrl(origin, courseId) } : {}),
    ...body,
    courseId,
    name: FILE_NAME[body.format](stage.name),
  };
  const kind = remote ? 'video' : 'export';
  const limits = renderQueueConfig();
  const exportId = randomUUID();
  if (asksAboutExports()) {
    // No transaction or queue lock while the host answers. The write checks both again.
    if (!(await hasRenderQueueStorage())) throw new RenderCommandError('STORAGE_UNSUPPORTED');
    const refused = await checkRenderLimits(pool, { kind, ownerId, ...limits });
    if (refused) throw new RenderCommandError(refused);
    await admitExport({ principal, exportId, courseId, options: { ...body }, headers });
  }
  return courseExports.once(principal, command, async (tx) => {
    await admitJob(tx, kind, options, limits, { id: exportId, source });
    tx.afterCommit(remote ? wakeRenderQueueRunner : wakeCourseExportRunner);
    return exportId;
  });
}
