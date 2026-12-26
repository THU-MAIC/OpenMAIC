import { addressed, hidingConnections } from '@/lib/server/connection-text';
import { retiredProviderFieldsResponse } from '@/lib/server/retired-provider-fields';
import { authorizeMediaModel } from '@/lib/server/model-config/media';
import { modelAuthorizationResponse } from '@/lib/server/api-response';
import { NextRequest } from 'next/server';
import { ASRInputLimitError, transcribeAudio } from '@/lib/audio/asr-providers';
import { resolveMediaSlot, type MediaConnection } from '@/lib/server/model-config/media';
import { requestWorkspaceId } from '@/lib/server/model-config/runtime';
import {
  savedMediaConnection,
  savedProviderRef,
  savedProviderResponse,
} from '@/lib/server/model-config/saved-provider';
import type { ASRProviderId } from '@/lib/audio/types';
import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import { findUnsafeNetworkTargetError } from '@/lib/server/ssrf-guard';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';
const log = createLogger('Transcription');

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handle(req));
}

async function handle(req: NextRequest): Promise<Response> {
  let resolvedProviderId: string | undefined;
  let resolvedModelId: string | undefined;
  try {
    const formData = await req.formData();
    const retired = retiredProviderFieldsResponse(formData, [
      'providerId',
      'modelId',
      'apiKey',
      'baseUrl',
    ]);
    if (retired) return retired;
    const audioFile = formData.get('audio') as File;
    const language = formData.get('language') as string | null;

    if (!audioFile) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'Audio file is required');
    }

    // Transcription uses the configured ASR slot.
    // A settings test names a saved provider instead (`previewProvider`, with
    // an optional `previewModel`): the server's configuration of it.
    let connection: MediaConnection;
    try {
      const preview = savedProviderRef(
        formData.get('previewProvider') ?? undefined,
        formData.get('previewModel') ?? undefined,
      );
      connection = preview
        ? await savedMediaConnection(await requestWorkspaceId(req), 'asr', preview)
        : await resolveMediaSlot('asr', {
            workspaceId: await requestWorkspaceId(req),
          });
    } catch (error) {
      const refused = savedProviderResponse(error, 'Speech recognition');
      if (refused) return refused;
      throw error;
    }
    resolvedProviderId = connection.providerId;

    const config = {
      providerId: connection.providerId as ASRProviderId,
      modelId: connection.modelId,
      language: language || 'auto',
      apiKey: connection.apiKey ?? '',
      baseUrl: connection.baseUrl,
      // A user-supplied endpoint is judged under the strict public policy,
      // even when the operator enabled local networks for their own backend.
      publicOnly: connection.userEndpoint,
      // A server-configured provider's endpoint may be on a local network.
      managed: connection.managed,
    };
    // Reflect the resolved (possibly server-pinned) model in failure logs.
    authorizeMediaModel(connection, 'asr', config.modelId);
    resolvedModelId = config.modelId;

    // Transcribe using the provider system
    const result = await hidingConnections(
      [addressed('asr', connection.providerId, connection)],
      () => transcribeAudio(config, audioFile),
    );

    return apiSuccess({ text: result.text });
  } catch (error) {
    const authorization = modelAuthorizationResponse(error);
    if (authorization) return authorization;
    log.error(
      `Transcription failed [provider=${resolvedProviderId ?? 'unknown'}, model=${resolvedModelId ?? 'default'}]:`,
      error,
    );
    // Over the provider's size/duration limit: tell the user what to change.
    if (error instanceof ASRInputLimitError) {
      return apiError('ASR_INPUT_TOO_LARGE', 413, error.message);
    }
    const blocked = findUnsafeNetworkTargetError(error);
    if (blocked) {
      return apiError('INVALID_URL', 403, blocked.message);
    }
    return apiError(
      'TRANSCRIPTION_FAILED',
      500,
      'Transcription failed',
      error instanceof Error ? error.message : 'Unknown error',
    );
  }
}
