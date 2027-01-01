/** The process-scoped worker of the course exports, started in the Runtime. */
import { clearRenderOutput, writeRenderParts } from '@/lib/server/render-queue/bytes';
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
import type {
  ExportFormat,
  ExportNotices,
  StartExportBody,
} from '@/runtime/contract/schema/exports';

import type { ExportSource } from './commands';
import { subtitles } from './video';
import { coursePackage } from './course-package';
import { offlinePage } from './offline-page';
import { scriptMarkdown, scriptWord } from './script';
import { powerPoint, resourcePack } from './slides';

export interface ExportContext {
  /** Whose export it is: what this owner may not read is missing in the file. */
  readonly ownerId: string;
  readonly courseId: string;
  readonly source: ExportSource;
  readonly options: StartExportBody;
  /** The name the file is to have. */
  readonly name: string;
  readonly signal: AbortSignal;
  /** Say how much of the work is done, from 0 to 1. */
  progress(done: number): Promise<void>;
}

export interface ExportResult {
  notices: ExportNotices;
  /** When it became another kind of file than its name says. */
  name?: string;
}

/** Yields the file piece by piece. */
export type ExportFile = AsyncGenerator<Uint8Array, ExportResult>;

const FORMATS: Record<
  Exclude<ExportFormat, 'video' | 'video-project'>,
  (context: ExportContext) => ExportFile
> = {
  'course-package': coursePackage,
  'subtitles-srt': subtitles,
  'subtitles-vtt': subtitles,
  pptx: powerPoint,
  'resource-pack': resourcePack,
  html: offlinePage,
  'script-md': scriptMarkdown,
  'script-docx': scriptWord,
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
  const { courseId, name, ...options } = job.options!;
  if (options.format === 'video' || options.format === 'video-project')
    throw new Error('Expected a local export');
  const file = FORMATS[options.format]({
    ownerId: job.ownerId,
    courseId,
    source,
    options,
    name,
    signal,
    async progress(done) {
      signal.throwIfAborted();
      const report = { running: true, progress: Math.min(1, done), stage: null };
      if ((await heartbeatRenderJob(lease, report)) !== 'running') throw new JobLeaseLostError();
    },
  });
  let result: ExportResult | undefined;
  const pieces = (async function* () {
    result = yield* file;
  })();
  const total = await writeRenderParts(job.id, pieces, (part, bytes, queryable) =>
    recordRenderOutputPart(lease, part, bytes, queryable),
  );
  signal.throwIfAborted();
  if (total === null || !(await succeedRenderJob(lease, result))) {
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
