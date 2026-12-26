/** The process-scoped worker of the course exports, started in the Runtime. */
import { clearRenderOutput, writeRenderOutput } from '@/lib/server/render-queue/bytes';
import { JobLeaseLostError } from '@/lib/server/render-queue/job-errors';
import {
  heartbeatRenderJob,
  readJobSource,
  recordRenderOutputPart,
  succeedRenderJob,
  type ClaimedRenderJob,
} from '@/lib/server/render-queue/store';
import {
  startJobWorker,
  type JobWorkerConfig,
  type JobWorkerHandle,
} from '@/lib/server/render-queue/worker';
import type { ExportFormat, ExportNotices } from '@/runtime/contract/schema/exports';

import type { ExportSource } from './commands';
import { coursePackage } from './course-package';

export interface ExportContext {
  /** Whose export it is: what this owner may not read is missing in the file. */
  readonly ownerId: string;
  readonly courseId: string;
  readonly source: ExportSource;
  readonly signal: AbortSignal;
  /** Say how much of the work is done, from 0 to 1. */
  progress(done: number): Promise<void>;
}

/** Yields the file piece by piece; returns what it lacks. */
export type ExportFile = AsyncGenerator<Uint8Array, ExportNotices>;

const FORMATS: Record<ExportFormat, (context: ExportContext) => ExportFile> = {
  'course-package': coursePackage,
};

/**
 * Make the file of a claimed export and store it. An interrupted export starts
 * over: its file is made in one go.
 */
export async function exportCourse(
  { job, lease }: ClaimedRenderJob<'export'>,
  signal: AbortSignal,
): Promise<void> {
  if (!(await clearRenderOutput(lease))) throw new JobLeaseLostError();
  const source = await readJobSource<ExportSource>(lease);
  if (!source) throw new JobLeaseLostError();
  const { courseId, format } = job.options!;
  const file = FORMATS[format]({
    ownerId: job.ownerId,
    courseId,
    source,
    signal,
    async progress(done) {
      signal.throwIfAborted();
      const report = { running: true, progress: Math.min(1, done), stage: null };
      if ((await heartbeatRenderJob(lease, report)) !== 'running') throw new JobLeaseLostError();
    },
  });
  let notices: ExportNotices | undefined;
  const pieces = (async function* () {
    notices = yield* file;
  })();
  const total = await writeRenderOutput(job.id, pieces, (part, bytes, queryable) =>
    recordRenderOutputPart(lease, part, bytes, queryable),
  );
  signal.throwIfAborted();
  if (total === null || !(await succeedRenderJob(lease, { notices }))) {
    throw new JobLeaseLostError();
  }
}

const RUNNER_KEY = Symbol.for('openmaic.course-export.runner');
const runnerState = globalThis as typeof globalThis & { [RUNNER_KEY]?: JobWorkerHandle };

/** Ask this process's runner to scan now (an export was just queued). */
export function wakeCourseExportRunner(): void {
  runnerState[RUNNER_KEY]?.wake();
}

export function startCourseExportRunner(
  options: { config?: Partial<JobWorkerConfig> } = {},
): JobWorkerHandle {
  const worker = startJobWorker({
    kind: 'export',
    failedCode: 'EXPORT_FAILED',
    // An export that waits for a slow site does not hold back everyone else's.
    concurrency: 2,
    work: exportCourse,
    ...options,
  });
  const handle: JobWorkerHandle = {
    wake: worker.wake,
    async stop(stopOptions) {
      if (runnerState[RUNNER_KEY] === handle) delete runnerState[RUNNER_KEY];
      await worker.stop(stopOptions);
    },
  };
  runnerState[RUNNER_KEY] = handle;
  return handle;
}
