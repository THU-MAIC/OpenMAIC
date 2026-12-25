/**
 * Image: generate one image from a prompt through the image slot's provider.
 * Moved from POST /api/generate/image, which keeps resolving the slot (with
 * the request's deprecated provider headers) and mapping failures to its
 * responses.
 */
import { authorizeMediaModel } from '@/lib/server/model-config/media';
import { IMAGE_PROVIDERS } from '@/lib/media/image-providers';
import { generateImage } from '@/lib/server/media/image-registry';
import type {
  ImageGenerationOptions,
  ImageGenerationResult,
  ImageProviderId,
} from '@/lib/media/types';
import { resolveImageModel } from '@/lib/server/provider-config';
import type { MediaConnection } from '@/lib/server/model-config/media';
import { callMediaProvider, withMediaProviderFetch } from '@/lib/server/media-provider-fetch';
import {
  formatImageSizeIssues,
  UnsupportedImageSizeError,
  validateImageSize,
} from '@/lib/media/image-size-rules';
import { recordGenerationUsage } from '@/lib/server/usage-storage';

import { StepRefusal, type StepContext } from './context';

export interface ImageInput {
  options: ImageGenerationOptions;
  /** The image slot's connection. */
  connection: MediaConnection;
  /**
   * The model a deprecated request names; it still applies, through the
   * provider's allowlist, on the legacy default provider.
   */
  requestedModel?: string;
}

export type ImageRefusal =
  | 'missing-api-key'
  | 'missing-model'
  /** A size the model does not take; the message lists what it accepts. */
  | 'invalid-options';

/**
 * The options to hand the provider: sized for the model. A size the model does
 * not take refuses the step before any provider call.
 */
function sizeForModel(
  providerId: ImageProviderId,
  model: string | undefined,
  options: ImageGenerationOptions,
  ctx: StepContext,
): ImageGenerationOptions {
  try {
    return validateImageSize(providerId, model, options).options;
  } catch (error) {
    if (!(error instanceof UnsupportedImageSizeError)) throw error;
    ctx.log.warn(error.message);
    throw new StepRefusal<ImageRefusal>('invalid-options', formatImageSizeIssues(error.issues));
  }
}

export async function generateImageStep(
  input: ImageInput,
  ctx: StepContext,
): Promise<ImageGenerationResult> {
  const { connection } = input;
  const { providerId, apiKey, baseUrl, managed } = connection as MediaConnection & {
    providerId: ImageProviderId;
  };
  const provider = IMAGE_PROVIDERS[providerId];
  if (provider?.requiresApiKey && !connection.apiKeyOptional && !apiKey) {
    throw new StepRefusal<ImageRefusal>(
      'missing-api-key',
      `No API key configured for image provider: ${providerId}`,
    );
  }
  // A configured slot without a model uses the provider's first catalogue
  // model (unless the preset distrusts the catalogue). On the legacy default
  // provider the request's model still applies through its allowlist, as before slots.
  const model =
    connection.origin === 'configuration'
      ? (connection.modelId ??
        (connection.trustsModelCatalogue === false ? undefined : provider?.models?.[0]?.id))
      : connection.origin === 'default'
        ? resolveImageModel(providerId, input.requestedModel)
        : connection.modelId;
  // Workflow-based providers (e.g. comfyui-image) have no model catalog and
  // need no model; everyone else must resolve one.
  if (!model && provider?.models && provider.models.length > 0) {
    throw new StepRefusal<ImageRefusal>(
      'missing-model',
      `No model configured for image provider: ${providerId}`,
    );
  }

  authorizeMediaModel(connection, 'image', model);
  // Custom OpenAI-compatible endpoints serve unlisted models whose size limits
  // differ from GPT Image 2; do not enforce OpenAI catalog size rules on them.
  const sizedOptions =
    connection.trustsModelCatalogue === false
      ? input.options
      : sizeForModel(providerId, model, input.options, ctx);

  ctx.log.info(
    `Generating image: provider=${providerId}, model=${model || 'default'}, ` +
      `prompt="${sizedOptions.prompt.slice(0, 80)}...", size=${sizedOptions.width ?? 'auto'}x${sizedOptions.height ?? 'auto'}`,
  );

  const result = await callMediaProvider(
    withMediaProviderFetch(
      { providerId, apiKey: apiKey ?? '', baseUrl, model },
      managed,
      connection.userEndpoint,
    ),
    (config) => generateImage(config, sizedOptions),
  );

  void recordGenerationUsage({
    kind: 'image',
    unit: 'image',
    providerId,
    modelId: model,
    quantity: 1,
  });

  return result;
}
