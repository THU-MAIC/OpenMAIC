/**
 * The voices of the owner's speech service: listing, making and deleting them
 * in the account the owner's settings use. Provider-neutral: the provider's
 * VoiceRegistrationAdapter makes the calls.
 */
import { TTS_PROVIDERS } from '@/lib/audio/constants';
import { VoiceRefusedError, VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import { QwenVoiceCloneError, qwenVoiceCloneErrorMessage } from '@/lib/audio/qwen-voice-clone';
import { normalizeVoiceDesign } from '@/lib/audio/voice-design';
import {
  getVoiceRegistrationAdapter,
  type VoiceRegistrationConfig,
} from '@/lib/audio/voice-registration';
import { InvalidReferenceAudioError } from '@/lib/audio/wav-validate';
import { createLogger } from '@/lib/logger';
import { addressed, hideConnections } from '@/lib/server/connection-text';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  adapterOptions,
  authorizeMediaModel,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { resolveQwenVoiceCloneModel, resolveTTSModel } from '@/lib/server/provider-config';
import { findUnsafeNetworkTargetError } from '@/lib/server/ssrf-guard';
import {
  hostErrorCode,
  type DeleteVoiceBody,
  type RegisteredVoice,
  type RegisterVoiceBody,
  type VoiceList,
} from '@/runtime/contract';

import { listAccountVoicesForConnection, personalVoiceAccount } from './account-voices';
import {
  decodeRecording,
  loggedFailure,
  resolutionRefusal,
  speechConnection,
  SpeechRefusal,
} from './speech-call';

const log = createLogger('Voices');

const DEADLINE_MS = 29_000;
const EXISTS_LOOKUP_SLICE_MS = 5_000;

/** Which speech service the caller means, as it last saw the settings. */
interface ExpectedService {
  provider?: string;
  service?: string;
  expectedSeq?: number;
}

/** The speech service in use, unless the settings moved from the one the caller means. */
async function expectedConnection(
  principal: OwnerPrincipal,
  { provider, service, expectedSeq }: ExpectedService,
): Promise<MediaConnection> {
  const connection = await speechConnection(principal, 'tts', { expectedRevision: expectedSeq });
  if (
    (provider !== undefined && provider !== connection.providerId) ||
    (service !== undefined && service !== connection.serviceId)
  ) {
    throw new SpeechRefusal(409, 'CONFLICT', 'The active speech service has changed.');
  }
  return connection;
}

const deadlineOf = (signal: AbortSignal) =>
  AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)]);

/** Account management: a failure of the service says no more than that. */
async function onAccount<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (signal.aborted || error instanceof SpeechRefusal) throw error;
    const blocked = findUnsafeNetworkTargetError(error);
    if (blocked) throw new SpeechRefusal(403, 'INVALID_URL', blocked.message);
    throw new SpeechRefusal(
      502,
      'UPSTREAM_ERROR',
      'The speech provider could not complete the voice request.',
    );
  }
}

export async function listVoices(
  principal: OwnerPrincipal,
  expected: ExpectedService,
  signal: AbortSignal,
): Promise<VoiceList> {
  const connection = await expectedConnection(principal, expected);
  const voices = await onAccount(signal, () =>
    listAccountVoicesForConnection(connection, deadlineOf(signal)),
  );
  return {
    voices: voices.map(({ canDeleteRemote, ...voice }) => ({
      ...voice,
      ...(canDeleteRemote === undefined ? {} : { canDelete: canDeleteRemote }),
    })),
    canDelete: Boolean(personalVoiceAccount(connection)?.remove),
  };
}

/** Explicit remote deletion. Removing a saved profile is a separate, local operation. */
export async function deleteVoice(
  principal: OwnerPrincipal,
  voiceId: string,
  { kind, ...expected }: DeleteVoiceBody,
  signal: AbortSignal,
): Promise<{ voiceId: string }> {
  const id = voiceId.trim();
  if (!id) throw new SpeechRefusal(400, 'INVALID_REQUEST', 'A custom voice ID is required.');
  const connection = await expectedConnection(principal, expected);
  const account = personalVoiceAccount(connection);
  const remove = account?.remove;
  if (!remove) {
    throw new SpeechRefusal(
      403,
      'INVALID_REQUEST',
      'Deleting a provider voice requires your own speech service account.',
    );
  }
  await onAccount(signal, () => remove(account.config, id, deadlineOf(signal), kind));
  return { voiceId: id };
}

/** What the registration calls are made with; refuses a service that registers no voices. */
function registrationOf(connection: MediaConnection) {
  const { providerId } = connection;
  const adapter = getVoiceRegistrationAdapter(providerId);
  if (!adapter) {
    throw new SpeechRefusal(
      400,
      'INVALID_REQUEST',
      `Provider "${providerId}" does not support voice registration`,
    );
  }
  // Whether a configured provider registers voices depends on its options (a
  // VoxCPM backend without runtime registration does not).
  if (
    connection.origin === 'configuration' &&
    !adapter.supportsRegistration(adapterOptions(connection))
  ) {
    throw new SpeechRefusal(
      400,
      'INVALID_REQUEST',
      `Provider "${providerId}" does not support voice registration with its configured options`,
    );
  }
  const baseUrl =
    connection.baseUrl ?? TTS_PROVIDERS[providerId as keyof typeof TTS_PROVIDERS]?.defaultBaseUrl;
  if (!baseUrl) {
    throw new SpeechRefusal(400, 'MISSING_REQUIRED_FIELD', 'TTS base URL is required');
  }
  const config: VoiceRegistrationConfig = {
    baseUrl,
    apiKey: connection.apiKey ?? '',
    publicOnly: connection.userEndpoint,
    // A server-configured provider's endpoint may be on a local network.
    managed: connection.managed,
    model:
      providerId === 'qwen-tts'
        ? resolveQwenVoiceCloneModel()
        : connection.origin === 'configuration'
          ? connection.modelId
          : resolveTTSModel(providerId, connection.modelId),
  };
  return { adapter, config };
}

/**
 * Make sure a voice is registered under `voiceId`, so that later speech names
 * it by id:
 *  - a voice the account already has → nothing to do;
 *  - else a recording was sent → (re)register it;
 *  - else speak the design once, register that, and return the recording so
 *    that the caller can keep it.
 */
export async function registerVoice(
  principal: OwnerPrincipal,
  body: RegisterVoiceBody,
  signal: AbortSignal,
): Promise<RegisteredVoice> {
  const voiceId = body.voiceId.trim();
  if (!voiceId) throw new SpeechRefusal(400, 'MISSING_REQUIRED_FIELD', 'voiceId is required');
  const design = normalizeVoiceDesign(body.design);
  const { referenceAudio } = body;
  if (!design && !referenceAudio) {
    throw new SpeechRefusal(400, 'MISSING_REQUIRED_FIELD', 'design or referenceAudio is required');
  }
  // Each service checks the recording's length itself, which takes the bytes.
  if (referenceAudio) decodeRecording(referenceAudio);

  const deadline = deadlineOf(signal);
  const connection = await expectedConnection(principal, body);
  const { providerId } = connection;
  const { adapter, config } = registrationOf(connection);
  try {
    authorizeMediaModel(connection, 'tts', config.model);

    // Already registered → no-op (also avoids a redundant re-register when the
    // client offered a cached clip but the voice is still live on the backend).
    const lookup = AbortSignal.any([deadline, AbortSignal.timeout(EXISTS_LOOKUP_SLICE_MS)]);
    let exists: boolean | 'unknown' = false;
    try {
      exists = await adapter.voiceExists(config, voiceId, lookup);
    } catch (error) {
      if (!lookup.aborted || deadline.aborted) throw error;
      // A slow preflight must not consume the whole deadline. Enrollment proceeds
      // with the same outer deadline and remains the authoritative operation.
    }
    if (exists === true) return { voiceId, registered: true };

    // Missing or ambiguous, but the client has the cached reference clip →
    // idempotently re-register it. This preserves the original timbre and avoids
    // blind fresh enrollment after an inconclusive paginated lookup.
    if (referenceAudio) {
      const registered = await adapter.registerVoice(
        config,
        {
          voiceId,
          referenceAudioBase64: referenceAudio,
          mimeType: body.mimeType,
          refText: body.referenceText,
        },
        deadline,
      );
      return { voiceId: registered, registered: true };
    }

    // First use → speak the design once, register that, return the clip.
    if (adapter.supportsBootstrapReferenceClip === false) {
      throw new SpeechRefusal(400, 'INVALID_REQUEST', 'This provider requires reference audio');
    }
    const clip = await adapter.bootstrapReferenceClip(
      config,
      { design: design!, language: body.language },
      deadline,
    );
    const registered = await adapter.registerVoice(config, { voiceId, ...clip }, deadline);
    log.info(`Registered auto voice ${voiceId} for provider ${providerId}`);
    return {
      voiceId: registered,
      registered: true,
      referenceAudio: clip.referenceAudioBase64,
      mimeType: clip.mimeType,
    };
  } catch (caught) {
    if (signal.aborted || caught instanceof SpeechRefusal) throw caught;
    const error = hideConnections(caught, [addressed('tts', providerId, connection)]);
    if (error instanceof ModelAuthorizationError) throw await resolutionRefusal(error, 'tts');
    if (error instanceof VoiceVerificationRequiredError) {
      return { voiceId: error.voiceId, registered: false, requiresVerification: true };
    }
    log.error(
      `Voice registration failed [provider=${providerId}, voiceId=${voiceId}]:`,
      loggedFailure(error, [
        referenceAudio,
        body.referenceText,
        design?.identity,
        design?.texture,
        design?.delivery,
      ]),
    );
    const blocked = findUnsafeNetworkTargetError(error);
    if (blocked) throw new SpeechRefusal(403, 'INVALID_URL', blocked.message);
    if (error instanceof QwenVoiceCloneError) {
      const message = qwenVoiceCloneErrorMessage(error);
      throw new SpeechRefusal(error.httpStatus || 502, hostErrorCode(error.code), message);
    }
    if (error instanceof InvalidReferenceAudioError) {
      throw new SpeechRefusal(400, hostErrorCode(error.code), error.message);
    }
    if (error instanceof VoiceRefusedError) {
      throw new SpeechRefusal(502, hostErrorCode(error.code), error.message);
    }
    if (deadline.aborted) {
      throw new SpeechRefusal(
        504,
        hostErrorCode('QWEN_VC_TIMEOUT'),
        'The voice registration request timed out.',
      );
    }
    throw new SpeechRefusal(
      500,
      'GENERATION_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
}
