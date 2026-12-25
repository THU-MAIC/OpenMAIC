/**
 * The headless classroom API (`POST /api/generate-classroom` and its poll) as
 * a view of a generation run (RFC #1754 §E), which the Runtime starts and
 * reads (`runtime/contract`, the `generations` resource).
 *
 * A submission starts a run with what the browser's defaults would choose for
 * a requirement alone: course-specific agents (the built-in ones when that
 * step fails), no interactive or task-engine mode, and the outline confirmed
 * by the run itself (`outlineReview: "auto"`). The job id is the run id, and a
 * poll maps the run onto the job contract earlier releases answered with:
 *
 * | run state                                    | job `status` |
 * |----------------------------------------------|--------------|
 * | `preparing`, before its first step           | `queued`     |
 * | `preparing`, `outlining`, `generating`       | `running`    |
 * | `awaiting_outline_confirmation` (transient)  | `running`    |
 * | `completed`                                  | `succeeded`  |
 * | `paused` (a step failed after its retries)   | `failed`     |
 * | `ended` (course deleted or run discarded)    | `failed`     |
 *
 * A paused run is not over (`retryable: true`, `runState: "paused"`):
 * `POST /api/v1/generations/<runId>/retry` re-runs the failed step, and the
 * job reads `running` again. A paused run does not count toward the owner's
 * limit on runs in progress; its Retry does. Images and videos that failed,
 * and speech clips the narration left silent, do not fail the job; they are
 * counted in `result.warning`.
 */
import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import type { ApiErrorCode } from '@/lib/server/api-response';
import { parseRunInput } from '@/lib/server/generation/run/input';
import type { StoredRun } from '@/lib/server/generation/run/store';
import type { GenerationRunInput } from '@/lib/server/generation/run/types';
import { ModelConfigurationError, SlotRequirementError } from '@/lib/server/model-config/llm';
import {
  backgroundWorkspaceId,
  SlotDisabledError,
  SlotUnassignedError,
} from '@/lib/server/model-config/runtime';
import { LLM_STAGES, type LlmStage } from '@/lib/server/model-routes';
import { resolveModel } from '@/lib/server/resolve-model';
import { answerHeaders, type RuntimeUnavailableError } from '@/lib/server/runtime-forward/forward';
import type { ErrorBody, GenerationSnapshot } from '@/runtime/contract/generated/sdk';

export const CLASSROOM_JOB_POLL_INTERVAL_MS = 5000;

const PDF_CONTENT_REMOVED_MESSAGE =
  'pdfContent is no longer accepted: upload the document through /api/v1/materials and pass the returned materialId in materialIds';

export type ParsedClassroomJobBody =
  | { ok: true; input: GenerationRunInput }
  | { ok: false; code: 'INVALID_REQUEST' | 'MISSING_REQUIRED_FIELD'; message: string };

/**
 * The request body is `{ requirement, materialIds? }`. Optional capabilities
 * are not request fields (they follow the server's model configuration), and
 * other unknown fields are ignored, the run's own options included. The one
 * removed field that is refused rather than ignored is `pdfContent`: ignoring
 * it would silently generate without the caller's document.
 */
export function parseClassroomJobBody(raw: unknown): ParsedClassroomJobBody {
  const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (body.pdfContent !== undefined) {
    return { ok: false, code: 'INVALID_REQUEST', message: PDF_CONTENT_REMOVED_MESSAGE };
  }
  if (typeof body.requirement !== 'string' || !body.requirement.trim()) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FIELD',
      message: 'Missing required field: requirement',
    };
  }
  const parsed = parseRunInput({
    requirement: body.requirement,
    ...(body.materialIds !== undefined ? { materialIds: body.materialIds } : {}),
    outlineReview: 'auto',
  });
  if (!parsed.ok) return { ok: false, code: 'INVALID_REQUEST', message: parsed.message };
  return { ok: true, input: parsed.value };
}

/**
 * The scene content stages, one per scene type, as the content step resolves
 * them (`course.content.<type>`, which inherits `course.content`, then `llm`).
 */
const CONTENT_STAGES = LLM_STAGES.filter((stage) => stage.startsWith('scene-content:'));

type ModelRefusal = { code: ApiErrorCode; message: string };

/** Why `stage` resolves to no usable model for the workspace, or null when it resolves. */
async function stageRefusal(
  stage: LlmStage,
  workspaceId: string | null,
): Promise<ModelRefusal | null> {
  try {
    await resolveModel({ stage, workspaceId });
    return null;
  } catch (error) {
    if (
      error instanceof SlotUnassignedError ||
      error instanceof SlotDisabledError ||
      error instanceof SlotRequirementError
    ) {
      return { code: 'MISSING_MODEL', message: error.message };
    }
    if (error instanceof ModelConfigurationError) {
      return { code: error.code, message: error.message };
    }
    throw error;
  }
}

/**
 * Refuse a submission no run could complete, which the Runtime would start and
 * pause at its first step without a model: the outline or the actions
 * stage, or every scene content type, resolves to no model for the owner
 * (none configured, the slot turned off, or a model that cannot do the job)
 * or to one the configuration cannot build (no key for a provider that needs
 * one, an endpoint or option it may not set). Checked without calling any
 * provider. Agent profiles are not required: a run falls back to the built-in
 * agents. When only some content types resolve the submission is accepted; a
 * scene of a type that does not resolve fails at its content step (the
 * outline does not avoid such types) and the run pauses there. Null when the
 * run can generate.
 */
export async function requiredModelRefusal(ownerId: string): Promise<ModelRefusal | null> {
  const workspaceId = await backgroundWorkspaceId(ownerId);
  const outline = await stageRefusal('scene-outlines-stream', workspaceId);
  if (outline) return outline;
  let firstContentRefusal: ModelRefusal | null = null;
  for (const stage of CONTENT_STAGES) {
    const refusal = await stageRefusal(stage, workspaceId);
    if (!refusal) {
      firstContentRefusal = null;
      break;
    }
    firstContentRefusal ??= refusal;
  }
  if (firstContentRefusal) return firstContentRefusal;
  return stageRefusal('scene-actions', workspaceId);
}

/** What describes the Runtime's own answer, not the refusal it carries. */
const ANSWER_ONLY = new Set(['content-type', 'cache-control', 'x-content-type-options']);

/**
 * The Runtime's refusal of a start in this API's envelope, with the headers a
 * host's refusal set. Throws for a fault of the Runtime.
 */
export async function runtimeRefusal(answer: Response, responseHeaders: Headers) {
  const { error } = (await answer.json()) as ErrorBody;
  if (error.code === 'INTERNAL_ERROR') throw new Error(`The Runtime failed: ${error.message}`);
  const response = ownerApiError(
    error.code as ApiErrorCode,
    answer.status,
    error.message,
    responseHeaders,
  );
  for (const [name, value] of answerHeaders(answer)) {
    if (!ANSWER_ONLY.has(name)) response.headers.append(name, value);
  }
  return response;
}

export function runtimeUnavailable(error: RuntimeUnavailableError, responseHeaders: Headers) {
  const response = ownerApiError('RUNTIME_UNAVAILABLE', 503, error.message, responseHeaders);
  response.headers.set('Retry-After', '5');
  return response;
}

/** What a job reads of its run's snapshot. */
type JobRun = Pick<
  GenerationSnapshot,
  'id' | 'state' | 'step' | 'stageId' | 'progress' | 'error' | 'media'
> & { input: Pick<GenerationSnapshot['input'], 'materialIds'> };

/** The run as its start left it, so that an accepted start needs no second answer. */
export function startedRun(id: string, input: GenerationRunInput): JobRun {
  return {
    id,
    state: 'preparing',
    step: null,
    stageId: null,
    progress: { scenesTotal: 0, scenesCompleted: 0 },
    error: null,
    media: {},
    input,
  };
}

/**
 * What the contract's snapshot does not say of a completed run: the speech
 * clips left silent, and what its media counted once the run is compacted.
 */
type RunOmissions = Pick<StoredRun, 'narrationUnvoiced' | 'mediaSummary'>;

export type ClassroomJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export type ClassroomJobStep =
  | 'queued'
  | 'initializing'
  | 'researching'
  | 'generating_outlines'
  | 'generating_scenes'
  | 'generating_media'
  | 'completed'
  | 'failed';

function jobStatus(run: JobRun): ClassroomJobStatus {
  const byState: Record<JobRun['state'], ClassroomJobStatus> = {
    preparing: run.step === null ? 'queued' : 'running',
    outlining: 'running',
    awaiting_outline_confirmation: 'running',
    generating: 'running',
    completed: 'succeeded',
    paused: 'failed',
    ended: 'failed',
  };
  return byState[run.state];
}

function jobStep(run: JobRun, status: ClassroomJobStatus): ClassroomJobStep {
  if (status === 'queued' || status === 'failed') return status;
  if (run.state === 'completed') return 'completed';
  if (run.step === 'material-analysis') return 'initializing';
  if (run.step === 'research') return 'researching';
  if (run.state === 'outlining' || run.state === 'awaiting_outline_confirmation') {
    return 'generating_outlines';
  }
  if (run.state === 'preparing') return 'researching';
  // Every scene is in and the media pass is finishing.
  const { scenesTotal, scenesCompleted } = run.progress;
  return scenesTotal > 0 && scenesCompleted >= scenesTotal
    ? 'generating_media'
    : 'generating_scenes';
}

/** 0–100, in the bands earlier releases reported. */
function jobProgress(run: JobRun, status: ClassroomJobStatus): number {
  if (status === 'queued') return 0;
  if (status === 'succeeded') return 100;
  const { scenesTotal, scenesCompleted } = run.progress;
  if (scenesTotal > 0) return Math.min(90, 30 + Math.floor((scenesCompleted / scenesTotal) * 60));
  if (run.state === 'preparing') return run.step === 'research' ? 10 : 5;
  return 15;
}

function jobMessage(run: JobRun, step: ClassroomJobStep): string {
  const { scenesTotal, scenesCompleted } = run.progress;
  switch (step) {
    case 'queued':
      return 'Classroom generation job queued';
    case 'initializing':
      return `Extracting ${run.input.materialIds.length} uploaded material(s)`;
    case 'researching':
      return 'Researching topic';
    case 'generating_outlines':
      return 'Generating scene outlines';
    case 'generating_scenes':
      return `Generated ${scenesCompleted}/${scenesTotal} scenes`;
    case 'generating_media':
      return 'Generating media files';
    case 'completed':
      return 'Classroom generation completed';
    case 'failed':
      return 'Classroom generation failed';
  }
}

function jobError(run: JobRun): string | undefined {
  if (run.state === 'paused') {
    const message = run.error?.message ?? 'A generation step failed';
    const failed = run.error?.step ? `${run.error.step}: ${message}` : message;
    return `${failed} (the run is paused and keeps what it generated; POST /api/v1/generations/${run.id}/retry with the body {}, Content-Type: application/json and a new Idempotency-Key header resumes it at this step)`;
  }
  if (run.state === 'ended') {
    return run.stageId
      ? 'The classroom was deleted before its generation finished'
      : 'The generation run was discarded';
  }
  return undefined;
}

/**
 * What a completed run left out: images and videos that failed (counted from
 * their checkpoints, or from the summary a compaction kept), and speech clips
 * its narration left silent.
 */
function completionWarning(run: JobRun, omissions: RunOmissions | null): string | undefined {
  const states = Object.values(run.media);
  const counts =
    states.length > 0
      ? {
          total: states.length,
          failed: states.filter((state) => state.status === 'failed').length,
        }
      : (omissions?.mediaSummary ?? { total: 0, failed: 0 });
  const parts: string[] = [];
  if (counts.failed > 0) {
    parts.push(
      `${counts.failed} of ${counts.total} images and videos could not be generated (see GET /api/v1/generations/${run.id}/snapshot; POST /api/v1/generations/${run.id}/retry retries a retryable one)`,
    );
  }
  const unvoiced = omissions?.narrationUnvoiced ?? 0;
  if (unvoiced > 0) {
    parts.push(
      `${unvoiced} speech clip${unvoiced === 1 ? ' was' : 's were'} left without narration`,
    );
  }
  return parts.length > 0 ? parts.join('; ') : undefined;
}

/** The job a poll answers with: the run, in the job contract. */
export function classroomJobView(
  run: JobRun,
  origin: string,
  omissions: RunOmissions | null = null,
) {
  const status = jobStatus(run);
  const step = jobStep(run, status);
  const warning = status === 'succeeded' ? completionWarning(run, omissions) : undefined;
  const error = jobError(run);
  return {
    jobId: run.id,
    /** The run behind the job: `/api/v1/generations/<runId>/…` (snapshot, events, Retry). */
    runId: run.id,
    runState: run.state,
    status,
    step,
    progress: jobProgress(run, status),
    message: warning ?? jobMessage(run, step),
    pollUrl: `${origin}/api/generate-classroom/${run.id}`,
    pollIntervalMs: CLASSROOM_JOB_POLL_INTERVAL_MS,
    scenesGenerated: run.progress.scenesCompleted,
    ...(run.progress.scenesTotal > 0 ? { totalScenes: run.progress.scenesTotal } : {}),
    ...(status === 'succeeded' && run.stageId
      ? {
          result: {
            classroomId: run.stageId,
            url: `${origin}/classroom/${run.stageId}`,
            scenesCount: run.progress.scenesCompleted,
            ...(warning ? { warning } : {}),
          },
        }
      : {}),
    ...(error ? { error } : {}),
    /** A failed job whose run is paused: a step Retry resumes it. */
    retryable: run.state === 'paused',
    done: status === 'succeeded' || status === 'failed',
  };
}
