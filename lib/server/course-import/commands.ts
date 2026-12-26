/**
 * The commands of a course import. Its upload and queue are those of a video
 * export (`../render-queue/commands.ts`); the import itself is `./runner.ts`.
 */
import { findAcceptedCommand, type AcceptedCommand } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { admitUpload, asksAboutUploads } from '@/lib/server/generation-run-hooks/upload';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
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
  if (bytes > IMPORT_PACKAGE_MAX_BYTES) throw new RenderCommandError('INVALID_SIZE');
  const command = { action: 'register', key, request: options };
  if (asksAboutUploads()) {
    // The repeat of an accepted command is not asked about.
    const { ownerId } = principal;
    const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
    const earlier = await findAcceptedCommand(pool, ownerId, { type: 'import', ...command });
    if (earlier) return earlier;
    const mimeType = 'application/zip';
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
