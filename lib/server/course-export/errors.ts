/** Why a course cannot be a file of the kind asked for. */
import { JobFailure } from '@/lib/server/render-queue/job-errors';

export const tooLarge = (message: string) => new JobFailure('EXPORT_TOO_LARGE', message);
export const nothing = (message: string) => new JobFailure('EXPORT_EMPTY', message);
