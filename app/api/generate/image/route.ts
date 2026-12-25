/**
 * Image Generation API
 *
 * Generates an image from a text prompt using the specified provider.
 * Called by the client during media generation after slides are produced.
 *
 * POST /api/generate/image
 *
 * Body: { prompt, negativePrompt?, width?, height?, aspectRatio?, style? }
 * Response: { success: boolean, result?: ImageGenerationResult, error?: string }
 */
import { modelAuthorizationResponse } from '@/lib/server/api-response';

import { NextRequest } from 'next/server';
import type { ImageGenerationOptions } from '@/lib/media/types';
import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess, type ApiErrorCode } from '@/lib/server/api-response';
import {
  mediaResolutionResponse,
  resolveMediaSlot,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import { requestWorkspaceId } from '@/lib/server/model-config/runtime';
import { runFailureCode } from '@/lib/server/generation/run/failure-code';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import { generateImageStep, type ImageRefusal } from '@/lib/server/generation/steps/image';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';

const log = createLogger('ImageGeneration API');

const REFUSAL_RESPONSES: Record<ImageRefusal, [ApiErrorCode, number]> = {
  'missing-api-key': ['MISSING_API_KEY', 401],
  'missing-model': ['MISSING_MODEL', 400],
  'invalid-options': ['INVALID_REQUEST', 400],
};

export function POST(request: NextRequest) {
  return withRequestServiceCaller(request, () => handle(request));
}

async function handle(request: NextRequest): Promise<Response> {
  try {
    const body = (await request.json()) as ImageGenerationOptions;

    if (!body.prompt) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'Missing prompt');
    }

    let connection: MediaConnection;
    try {
      connection = await resolveMediaSlot('image', {
        workspaceId: await requestWorkspaceId(request),
      });
    } catch (error) {
      const refused = mediaResolutionResponse(error, 'Image generation');
      if (refused) return refused;
      throw error;
    }
    let result;
    try {
      result = await generateImageStep(
        {
          options: body,
          connection,
        },
        { log },
      );
    } catch (error) {
      if (!(error instanceof StepRefusal)) throw error;
      const [code, status] = REFUSAL_RESPONSES[error.reason as ImageRefusal];
      return apiError(code, status, error.message);
    }

    return apiSuccess({ result });
  } catch (error) {
    const authorization = modelAuthorizationResponse(error);
    if (authorization) return authorization;
    const message = error instanceof Error ? error.message : String(error);
    // The provider's error text is logged only; the caller gets a fixed message
    // so an upstream body never reaches the response.
    // Detect content safety filter rejections (e.g. Seedream OutputImageSensitiveContentDetected)
    if (message.includes('SensitiveContent') || message.includes('sensitive information')) {
      log.warn(`Image blocked by content safety filter: ${message}`);
      return apiError(
        'CONTENT_SENSITIVE',
        400,
        'The image provider rejected this prompt under its content safety policy',
      );
    }
    log.error(`Image generation failed: ${message}`, error);
    return apiError(runFailureCode(error).errorCode, 500, 'Image generation failed');
  }
}
