/**
 * Video: generate one video from a prompt through the video slot's provider,
 * submitting the provider task and waiting for it. A caller that must survive
 * a restart learns the task before the wait (`onProviderTask`) and resumes the
 * wait on it later (`resume`), on the same connection only. Moved from POST /api/generate/video,
 * which keeps resolving the slot (with the request's deprecated provider
 * headers) and mapping failures to its responses.
 */
import { usageOwner } from '@/lib/server/usage-context';
import { authorizeMediaModel } from '@/lib/server/model-config/media';
import { normalizeVideoOptions, VIDEO_PROVIDERS } from '@/lib/media/video-providers';
import {
  describeVideoOptions,
  formatVideoOptionsIssues,
  hasVideoCapabilities,
  UnsupportedVideoOptionsError,
  validateVideoOptions,
} from '@/lib/media/video-capabilities';
import { generateVideo, videoTaskEndpoint } from '@/lib/server/media/video-registry';
import type {
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoProviderId,
} from '@/lib/media/types';
import { resolveVideoModel } from '@/lib/server/provider-config';
import type { MediaConnection } from '@/lib/server/model-config/media';
import { withVideoProviderFetch } from '@/lib/server/media-provider-fetch';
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
}

export interface VideoInput {
  options: VideoGenerationOptions;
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

/**
 * The options to hand the provider. A new task's options are validated for
 * the model; a value it does not accept refuses the step before any provider
 * call. A resumed task submits nothing, so a provider that validates per model
 * waits on it with the options as given, and one that does not keeps its
 * legacy normalization.
 */
function resolveStepOptions(
  providerId: VideoProviderId,
  model: string,
  input: VideoInput,
  ctx: StepContext,
): VideoGenerationOptions {
  if (input.resume) {
    return hasVideoCapabilities(providerId)
      ? input.options
      : normalizeVideoOptions(providerId, input.options);
  }
  try {
    return validateVideoOptions(providerId, model, input.options).options;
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
  const ownerId = await usageOwner();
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

  const options = resolveStepOptions(providerId, model, input, ctx);

  ctx.log.info(
    `Generating video: provider=${providerId}, model=${model}${resume ? ', resume=true' : ''}, ` +
      `prompt="${input.options.prompt.slice(0, 80)}...", ` +
      `requested={${describeVideoOptions(input.options)}}, resolved={${describeVideoOptions(options)}}`,
  );

  const config = withVideoProviderFetch({ providerId, apiKey, baseUrl, model }, managed);
  const result =
    onProviderTask || resume
      ? await generateVideo(config, options, {
          onSubmitted: onProviderTask
            ? (taskId) => onProviderTask({ taskId, providerId, model, endpoint })
            : undefined,
          resumeTaskId: resume?.taskId,
        })
      : await generateVideo(config, options);

  ctx.log.info(
    `Video generated: url=${result.url ? 'yes' : 'no'}, ${result.width}x${result.height}, ${result.duration}s`,
  );

  void recordGenerationUsage({
    ownerId,
    kind: 'video',
    unit: 'second',
    providerId,
    modelId: model,
    quantity: result.duration,
  });

  return result;
}
