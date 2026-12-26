/**
 * The commands of a course import. Its upload and queue are those of a video
 * export (`../render-queue/commands.ts`); the import itself is `./runner.ts`.
 */
import { findAcceptedCommand, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { isPptxMaterial, PPTX_MIME } from '@/lib/server/agent-runtime/pptx-mime';
import { admitUpload, asksAboutUploads } from '@/lib/server/generation-run-hooks/upload';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import { admitJob, RenderCommandError, uploadedJobs } from '@/lib/server/render-queue/commands';
import {
  IMPORT_PACKAGE_MAX_BYTES,
  type RegisterImportBody,
} from '@/runtime/contract/schema/imports';

import { wakeCourseImportRunner } from './runner';

/** Unfinished imports, across the deployment and of one owner. */
const LIMITS = { maxJobs: 20, maxJobsPerOwner: 3 };

export const imports = uploadedJobs('course-import', 'import', () => wakeCourseImportRunner());

export async function registerImportOnce(
  principal: OwnerPrincipal,
  key: string,
  options: RegisterImportBody,
  headers: Headers,
): Promise<AcceptedCommand> {
  const { name, bytes, folderId } = options;
  const pptx = isPptxMaterial({ originalName: name });
  const tooLarge = bytes > (pptx ? MATERIAL_DOCUMENT_UPLOAD_LIMIT : IMPORT_PACKAGE_MAX_BYTES);
  const command = { action: 'register', key, request: options };
  if (tooLarge || asksAboutUploads()) {
    // A retry keeps its original acceptance even if the upload limit has fallen.
    const { ownerId } = principal;
    const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
    const earlier = await findAcceptedCommand(pool, ownerId, { type: 'import', ...command });
    if (earlier) return earlier;
    if (tooLarge) throw new RenderCommandError('INVALID_SIZE');
    const mimeType = pptx ? PPTX_MIME : 'application/zip';
    await admitUpload({ principal, ownerId, name, mimeType, bytes, headers });
  }
  return imports.once(principal, command, async (tx) => {
    if (folderId) {
      const { rows } = await tx.db.query(
        'SELECT 1 FROM document_folders WHERE owner_id = $1 AND id = $2',
        [tx.actor.ownerId, folderId],
      );
      if (rows.length === 0) throw new RenderCommandError('FOLDER_NOT_FOUND');
    }
    return admitJob(tx, 'course-import', options, LIMITS);
  });
}
