/**
 * Text to audio and audio to text: one call to the owner's speech service
 * each, of which nothing is kept.
 */
import { randomUUID } from 'node:crypto';

import { asrFetchSignal } from '@/lib/audio/asr-fetch-signal';
import { ASRInputLimitError, transcribeAudio } from '@/lib/audio/asr-providers';
import { TTSVoiceUnavailableError } from '@/lib/audio/provider-error';
import { QwenVoiceCloneError, qwenVoiceCloneErrorMessage } from '@/lib/audio/qwen-voice-clone';
import {
  QwenTTSError,
  TTSInvalidResponseError,
  TTSRateLimitError,
} from '@/lib/audio/tts-providers';
import type { ASRProviderId } from '@/lib/audio/types';
import { createLogger } from '@/lib/logger';
import {
  addressed,
  hideConnections,
  hidingConnections,
  type CallConnection,
} from '@/lib/server/connection-text';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import {
  synthesizeNarration,
  type NarrationRefusal,
} from '@/lib/server/generation/steps/narration';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { authorizeMediaModel } from '@/lib/server/model-config/media';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { TTSModelNotAllowedError } from '@/lib/server/provider-config';
import { findUnsafeNetworkTargetError } from '@/lib/server/ssrf-guard';
import {
  hostErrorCode,
  type ErrorCode,
  type SynthesizedSpeech,
  type SynthesizeSpeechBody,
  type TranscribeBody,
} from '@/runtime/contract';

import {
  decodeRecording,
  loggedFailure,
  resolutionRefusal,
  speechConnection,
  SpeechRefusal,
} from './speech-call';

const log = createLogger('Speech');

// Undici's "fetch failed" omits the cause from its message. Only record known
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
const REFUSAL_CODES: Record<NarrationRefusal, ErrorCode> = {
  'voice-missing': 'MISSING_REQUIRED_FIELD',
  'client-side-provider': 'INVALID_REQUEST',
  'voice-context-required': 'VOICE_CONTEXT_REQUIRED',
  'missing-api-key': 'MISSING_API_KEY',
};

const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function synthesisRefusal(error: unknown): SpeechRefusal {
  const blocked = findUnsafeNetworkTargetError(error);
  if (blocked) return new SpeechRefusal(403, 'INVALID_URL', blocked.message);
  if (error instanceof TTSRateLimitError) {
    return new SpeechRefusal(429, 'RATE_LIMITED', error.message);
  }
  if (error instanceof QwenVoiceCloneError) {
    const message = qwenVoiceCloneErrorMessage(error);
    return new SpeechRefusal(error.httpStatus || 502, hostErrorCode(error.code), message);
  }
  if (
    error instanceof TTSInvalidResponseError ||
    error instanceof TTSVoiceUnavailableError ||
    error instanceof QwenTTSError ||
    error instanceof TTSModelNotAllowedError
  ) {
    return new SpeechRefusal(error.httpStatus, hostErrorCode(error.code), error.message);
  }
  return new SpeechRefusal(500, 'GENERATION_FAILED', textOf(error));
}

export async function synthesizeSpeech(
  principal: OwnerPrincipal,
  body: SynthesizeSpeechBody,
  signal: AbortSignal,
): Promise<SynthesizedSpeech> {
  const connection = await speechConnection(principal, 'tts', { preview: body.preview });
  // The provider and voice the narration resolves, for the failure log.
  const trace: { providerId?: string; voice?: string } = {};
  const audioId = randomUUID();
  const resumable = body.resumable === true;
  try {
    const { audio, format } = await synthesizeNarration(
      {
        text: body.text,
        audioId,
        connection,
        requestedVoice: body.voice?.trim(),
        speed: body.speed,
        providerOptions: body.providerOptions,
        retryConnectTimeout: resumable,
        trace,
      },
      { log, signal: resumable ? signal : undefined },
    );
    return { audio: Buffer.from(audio).toString('base64'), format };
  } catch (caught) {
    if (signal.aborted) throw caught;
    const error = hideConnections(caught, [addressed('tts', connection.providerId, connection)]);
    if (error instanceof ModelAuthorizationError) throw await resolutionRefusal(error, 'tts');
    if (error instanceof StepRefusal) {
      throw new SpeechRefusal(400, REFUSAL_CODES[error.reason as NarrationRefusal], error.message);
    }
    const code =
      error instanceof TypeError
        ? (error.cause as NodeJS.ErrnoException | undefined)?.code
        : undefined;
    const transport = code && transportCodes.has(code) ? `, transport=${code}` : '';
    const options = Object.values(body.providerOptions ?? {}).filter(
      (value) => typeof value === 'string',
    );
    log.error(
      `TTS generation failed [provider=${trace.providerId ?? 'unknown'}, voice=${trace.voice ?? 'unknown'}, audioId=${audioId}${transport}]:`,
      loggedFailure(error, [body.text, ...options]),
    );
    throw synthesisRefusal(error);
  }
}

export async function transcribe(
  principal: OwnerPrincipal,
  body: TranscribeBody,
  signal: AbortSignal,
): Promise<{ text: string }> {
  const recording = new File([decodeRecording(body.audio)], body.fileName ?? 'recording', {
    type: body.mimeType,
  });
  const connection = await speechConnection(principal, 'asr', { preview: body.preview });
  const service: CallConnection = addressed('asr', connection.providerId, connection);
  try {
    authorizeMediaModel(connection, 'asr', connection.modelId);
    const { text } = await hidingConnections([service], () =>
      asrFetchSignal.run(signal, () =>
        transcribeAudio(
          {
            providerId: connection.providerId as ASRProviderId,
            modelId: connection.modelId,
            language: body.language || 'auto',
            apiKey: connection.apiKey ?? '',
            baseUrl: connection.baseUrl,
            // A user-supplied endpoint is judged under the strict public policy,
            // even when the operator enabled local networks for their own backend.
            publicOnly: connection.userEndpoint,
            // A server-configured provider's endpoint may be on a local network.
            managed: connection.managed,
          },
          recording,
        ),
      ),
    );
    return { text };
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ModelAuthorizationError) throw await resolutionRefusal(error, 'asr');
    log.error(
      `Transcription failed [provider=${connection.providerId}, model=${connection.modelId ?? 'default'}]:`,
      loggedFailure(error, [body.audio]),
    );
    // Over the provider's size/duration limit: tell the user what to change.
    if (error instanceof ASRInputLimitError) {
      throw new SpeechRefusal(413, 'ASR_INPUT_TOO_LARGE', error.message);
    }
    const blocked = findUnsafeNetworkTargetError(error);
    if (blocked) throw new SpeechRefusal(403, 'INVALID_URL', blocked.message);
    throw new SpeechRefusal(500, 'TRANSCRIPTION_FAILED', textOf(error));
  }
}
