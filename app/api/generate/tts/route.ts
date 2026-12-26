/**
 * Single TTS Generation API
 *
 * Generates TTS audio for a single text string and returns base64-encoded audio.
 * Called by the client in parallel for each speech action after a scene is generated.
 * The synthesis is the narration step (lib/server/generation/steps/narration.ts).
 *
 * POST /api/generate/tts
 */
import { addressed, hideConnections, type CallConnection } from '@/lib/server/connection-text';
import { retiredProviderFieldsResponse } from '@/lib/server/retired-provider-fields';
import { modelAuthorizationResponse } from '@/lib/server/api-response';

import { NextRequest } from 'next/server';
import {
  QwenTTSError,
  TTSInvalidResponseError,
  TTSRateLimitError,
} from '@/lib/audio/tts-providers';
import { TTSModelNotAllowedError } from '@/lib/server/provider-config';
import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess, type ApiErrorCode } from '@/lib/server/api-response';
import { findUnsafeNetworkTargetError } from '@/lib/server/ssrf-guard';
import { QwenVoiceCloneError, qwenVoiceCloneErrorMessage } from '@/lib/audio/qwen-voice-clone';
import { TTSVoiceUnavailableError } from '@/lib/audio/provider-error';
import { resolveMediaSlot, type MediaConnection } from '@/lib/server/model-config/media';
import { requestWorkspaceId } from '@/lib/server/model-config/runtime';
import {
  savedMediaConnection,
  savedProviderRef,
  savedProviderResponse,
} from '@/lib/server/model-config/saved-provider';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import {
  synthesizeNarration,
  type NarrationRefusal,
} from '@/lib/server/generation/steps/narration';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';

const log = createLogger('TTS API');

// Undici's "fetch failed" omits the cause from its stack. Only record known
// transport codes: a cause's message can contain endpoint or credential details.
const transportCodes = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);

/** Every narration refusal is the request's to fix. */
const REFUSAL_CODES: Record<NarrationRefusal, ApiErrorCode> = {
  'voice-missing': 'MISSING_REQUIRED_FIELD',
  'client-side-provider': 'INVALID_REQUEST',
  'voice-context-required': 'VOXCPM_AUTO_VOICE_REQUIRES_CONTEXT',
  'missing-api-key': 'MISSING_API_KEY',
};

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handle(req));
}

async function handle(req: NextRequest): Promise<Response> {
  // The provider and voice the narration resolves, for the failure log.
  const trace: { providerId?: string; voice?: string } = {};
  let audioId: string | undefined;
  let service: CallConnection | undefined;
  try {
    const body = await req.json();
    const retired = retiredProviderFieldsResponse(body, [
      'ttsProviderId',
      'ttsApiKey',
      'ttsBaseUrl',
      'ttsModelId',
    ]);
    if (retired) return retired;
    const { text, ttsSpeed, ttsProviderOptions } = body;
    const requestedVoice = typeof body.ttsVoice === 'string' ? body.ttsVoice.trim() : undefined;
    audioId = body.audioId;

    // A voice that is sent must say something; an absent one means the default.
    if (!text || !audioId || (body.ttsVoice !== undefined && !requestedVoice)) {
      return apiError(
        'MISSING_REQUIRED_FIELD',
        400,
        'Missing required fields: text, audioId (and a non-empty ttsVoice when sent)',
      );
    }

    // Synthesis uses the configured TTS slot.
    // A settings preview names a saved provider instead (`previewProvider`,
    // with an optional `previewModel`): the server's configuration of it.
    let connection: MediaConnection;
    try {
      const preview = savedProviderRef(body.previewProvider, body.previewModel);
      connection = preview
        ? await savedMediaConnection(await requestWorkspaceId(req), 'tts', preview)
        : await resolveMediaSlot('tts', {
            workspaceId: await requestWorkspaceId(req),
          });
    } catch (error) {
      const refused = savedProviderResponse(error, 'Text to speech');
      if (refused) return refused;
      throw error;
    }
    service = addressed('tts', connection.providerId, connection);
    const resumable = body.resumableNarration === true;
    const narration = await synthesizeNarration(
      {
        text,
        audioId,
        connection,
        requestedVoice,
        speed: ttsSpeed,
        providerOptions: ttsProviderOptions,
        retryConnectTimeout: resumable,
        trace,
      },
      { log, signal: resumable ? req.signal : undefined },
    );

    // Convert to base64
    const base64 = Buffer.from(narration.audio).toString('base64');

    return apiSuccess({
      audioId,
      base64,
      format: narration.format,
    });
  } catch (caught) {
    const error = hideConnections(caught, service ? [service] : []);
    const authorization = modelAuthorizationResponse(error);
    if (authorization) return authorization;
    if (error instanceof StepRefusal) {
      return apiError(REFUSAL_CODES[error.reason as NarrationRefusal], 400, error.message);
    }
    const code =
      error instanceof TypeError
        ? (error.cause as NodeJS.ErrnoException | undefined)?.code
        : undefined;
    const transport = code && transportCodes.has(code) ? `, transport=${code}` : '';
    log.error(
      `TTS generation failed [provider=${trace.providerId ?? 'unknown'}, voice=${trace.voice ?? 'unknown'}, audioId=${audioId ?? 'unknown'}${transport}]:`,
      error,
    );
    const blocked = findUnsafeNetworkTargetError(error);
    if (blocked) {
      return apiError('INVALID_URL', 403, blocked.message);
    }
    if (error instanceof TTSRateLimitError) {
      return apiError('RATE_LIMITED', 429, error.message);
    }
    if (error instanceof TTSInvalidResponseError || error instanceof TTSVoiceUnavailableError) {
      return apiError(error.code, error.httpStatus, error.message);
    }
    if (error instanceof QwenVoiceCloneError) {
      return apiError(error.code, error.httpStatus || 502, qwenVoiceCloneErrorMessage(error));
    }
    if (error instanceof QwenTTSError) {
      return apiError(error.code, error.httpStatus, error.message);
    }
    if (error instanceof TTSModelNotAllowedError) {
      return apiError(error.code, error.httpStatus, error.message);
    }
    return apiError(
      'GENERATION_FAILED',
      500,
      error instanceof Error ? error.message : String(error),
    );
  }
}
