import { courseLibrary } from '@/lib/course-library-client';
import { createLogger } from '@/lib/logger';

const log = createLogger('ServerAPI');

/**
 * Course-name cap, shared with the Runtime contract, `PATCH /api/stages/:id`
 * and the publish dialog. Enforced client-side too so a too-long name is
 * refused at the keyboard rather than by a 400.
 */
export const STAGE_NAME_MAX_LENGTH = 120;

/** Why the server refused a rename, in the shape the UI wants to message. */
export type StageRenameRefusal = 'invalidName' | 'forbidden' | 'notFound' | 'failed';

export class StageRenameError extends Error {
  constructor(readonly kind: StageRenameRefusal) {
    super(`stage rename refused: ${kind}`);
    this.name = 'StageRenameError';
  }
}

/**
 * Rename a course through the Runtime, which owns the whole rule: the owner
 * gate is re-checked inside the write transaction and the name lands in the
 * stage document alone, so whatever else the course holds by then is kept. A
 * client-side read-modify-write of the document could not promise that.
 *
 * Returns the name the server stored (without surrounding space), so the caller
 * renders what was persisted rather than what was typed.
 */
export async function apiRenameStage(id: string, name: string): Promise<string> {
  try {
    await courseLibrary.renameCourse(id, name);
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    // No answer at all, after the command was sent again.
    if (typeof status !== 'number') throw error;
    log.error(`Failed to rename stage ${id}: HTTP ${status}`);
    throw new StageRenameError(
      status === 400
        ? 'invalidName'
        : status === 403
          ? 'forbidden'
          : status === 404
            ? 'notFound'
            : 'failed',
    );
  }
  return name.trim();
}
