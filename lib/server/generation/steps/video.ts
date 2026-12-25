/**
 * Video: generate one video from a prompt through the video slot's provider,
 * submitting the provider task and waiting for it. A caller that must survive
 * a restart learns the task before the wait (`onProviderTask`) and resumes the
 * wait on it later (`resume`), on the same connection only. Moved from POST /api/generate/video,
 * which keeps resolving the slot (with the request's deprecated provider
 * headers) and mapping failures to its responses.
 */
import { authorizeMediaModel } from '@/lib/server/model-config/media';
import { VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import {
  describeVideoOptions,
  formatVideoOptionsIssues,
  UnsupportedVideoOptionsError,
  validateVideoOptions,
} from '@/lib/media/video-capabilities';
import {
  generateVideo,
  liveVideoOptions,
  videoTaskEndpoint,
} from '@/lib/server/media/video-registry';
import type {
  VideoGenerationConfig,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoProviderId,
} from '@/lib/media/types';
import { resolveVideoModel } from '@/lib/server/provider-config';
import type { MediaConnection } from '@/lib/server/model-config/media';
import { callMediaProvider, withVideoProviderFetch } from '@/lib/server/media-provider-fetch';
import { acceptedServiceCallId } from '@/lib/server/service-calls/scope';
import { recordGenerationUsage } from '@/lib/server/usage-storage';

import { StepRefusal, type StepContext } from './context';

/**
 * A submitted provider task and the connection it was submitted on: a task id
 * means something only to that provider, model (one provider's models may use
 * different task APIs) and endpoint.
 */
export interface VideoProviderTask {
  taskId: string;
  providerId: string;
  model: string;
  /** The effective endpoint (videoTaskEndpoint), not the configured base URL. */
  endpoint: string;
  /**
   * The id the host's service call hook knows the submission by; the requests
   * that wait on the task repeat it. Absent on a task stored before it was kept.
   */
  callId?: string;
}

export interface VideoInput {
  options: VideoGenerationOptions;
  /** Course generation and media retry use the same outline defaults. */
  fromOutline?: boolean;
  /** The video slot's connection. */
  connection: MediaConnection;
  /**
   * The model a deprecated request names; it still applies, through the
   * provider's allowlist, on the legacy default provider.
   */
  requestedModel?: string;
  /** Told the provider task once it is submitted, before the step waits on it. */
  onProviderTask?: (task: VideoProviderTask) => void | Promise<void>;
  /**
   * Wait on this provider task, submitted earlier, instead of submitting a new
   * one. Refused when the slot no longer resolves to the connection it was
   * submitted on.
   */
  resume?: VideoProviderTask;
}

export type VideoRefusal =
  | 'missing-api-key'
  | 'missing-model'
  /** The task to resume was submitted on another provider, model or endpoint. */
  | 'task-connection-changed'
  /** An option value the model does not accept; the message lists the supported ones. */
  | 'invalid-options';

/** Polling an existing task neither submits options nor needs today's catalog. */
async function resolveStepOptions(
  config: VideoGenerationConfig & { model: string },
  input: VideoInput,
  ctx: StepContext,
): Promise<VideoGenerationOptions> {
  if (input.resume) return input.options;
  try {
    const live = await liveVideoOptions(config);
    // Static providers keep the course's landscape default. A catalog-backed
    // model chooses its own ratio when the outline did not request one.
    const options =
      input.fromOutline && !live && input.options.aspectRatio == null
        ? { ...input.options, aspectRatio: '16:9' as const }
        : input.options;
    return validateVideoOptions(config.providerId, config.model, options, live).options;
  } catch (error) {
    if (!(error instanceof UnsupportedVideoOptionsError)) throw error;
    ctx.log.warn(error.message);
    throw new StepRefusal<VideoRefusal>('invalid-options', formatVideoOptionsIssues(error.issues));
  }
}

/**
 * The model a video step calls on a connection. A configured slot without a
 * model uses the provider's first catalogue model. On the legacy default
 * provider the request's model still applies through its allowlist, as
 * before slots.
 */
export function resolveVideoStepModel(
  connection: MediaConnection,
  requestedModel?: string,
): string | undefined {
  const providerId = connection.providerId as VideoProviderId;
  return connection.origin === 'configuration'
    ? (connection.modelId ?? VIDEO_PROVIDERS[providerId]?.models?.[0]?.id)
    : connection.origin === 'default'
      ? resolveVideoModel(providerId, requestedModel)
      : connection.modelId;
}

export async function generateVideoStep(
  input: VideoInput,
  ctx: StepContext,
): Promise<VideoGenerationResult> {
  const { connection } = input;
  const providerId = connection.providerId as VideoProviderId;
  const { apiKey, baseUrl, managed } = connection;
  if (!apiKey) {
    throw new StepRefusal<VideoRefusal>(
      'missing-api-key',
      `No API key configured for video provider: ${providerId}`,
    );
  }
  const model = resolveVideoStepModel(connection, input.requestedModel);
  if (!model) {
    throw new StepRefusal<VideoRefusal>(
      'missing-model',
      `No model configured for video provider: ${providerId}`,
    );
  }

  authorizeMediaModel(connection, 'video', model);
  const { resume, onProviderTask } = input;
  const endpoint = videoTaskEndpoint(providerId, baseUrl);
  if (
    resume &&
    (resume.providerId !== providerId || resume.model !== model || resume.endpoint !== endpoint)
  ) {
    throw new StepRefusal<VideoRefusal>(
      'task-connection-changed',
      `The video task ${resume.taskId} was submitted to ${resume.providerId} (${resume.model}), which is no longer the video slot's connection`,
    );
  }

  const config = withVideoProviderFetch({ providerId, apiKey, baseUrl, model }, managed);
  const options = await resolveStepOptions(config, input, ctx);

  ctx.log.info(
    `Generating video: provider=${providerId}, model=${model}${resume ? ', resume=true' : ''}, ` +
      `prompt="${input.options.prompt.slice(0, 80)}...", ` +
      `requested={${describeVideoOptions(input.options)}}, resolved={${describeVideoOptions(options)}}`,
  );

  const result = await callMediaProvider(config, (watched) =>
    onProviderTask || resume
      ? generateVideo(
          watched,
          options,
          {
            onSubmitted: onProviderTask
              ? (taskId) => {
                  const callId = acceptedServiceCallId();
                  return onProviderTask({
                    taskId,
                    providerId,
                    model,
                    endpoint,
                    ...(callId ? { callId } : {}),
                  });
                }
              : undefined,
            resumeTaskId: resume?.taskId,
          },
          resume && (resume.callId ?? `${providerId}:${resume.taskId}`),
        )
      : generateVideo(watched, options),
  );

  ctx.log.info(
    `Video generated: url=${result.url ? 'yes' : 'no'}, ${result.width}x${result.height}, ${result.duration}s`,
  );

  void recordGenerationUsage({
    kind: 'video',
    unit: 'second',
    providerId,
    modelId: model,
    quantity: result.duration,
  });

  return result;
}
