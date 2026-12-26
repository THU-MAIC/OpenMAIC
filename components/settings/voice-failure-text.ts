import { InvalidReferenceAudioError, ReferenceSampleError } from '@/lib/audio/wav-validate';
import { errorText, hostErrorText } from '@/lib/i18n/error-text';
import { speechErrorCode } from '@/lib/speech-client';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The sentences of the codes that speak of a voice or its sample. */
const VOICE_SENTENCES: Readonly<Record<string, string>> = {
  // The sample.
  QWEN_VC_REFERENCE_AUDIO_INVALID: 'settings.accountVoiceReferenceHint',
  VOICE_SAMPLE_TOO_LARGE: 'settings.voxcpmReferenceAudioLimitHint',
  ASR_INPUT_TOO_LARGE: 'voice.error.tooLarge',
  VOICE_SAMPLE_UNREADABLE: 'settings.voiceSampleUnreadable',
  VOICE_SAMPLE_UNCLEAR: 'settings.voiceSampleUnclear',
  VOICE_SAMPLE_REJECTED: 'settings.voiceSampleRejected',
  QWEN_VC_VOICE_REJECTED: 'settings.voiceSampleRejected',
  // The account and the voice.
  VOICE_ACCOUNT_FULL: 'settings.voiceAccountFull',
  VOICE_ACCOUNT_UNVERIFIED: 'settings.voiceAccountUnverified',
  QWEN_VC_VOICE_PROCESSING: 'settings.voiceProcessing',
  QWEN_VC_RECLONE_REQUIRED: 'settings.qwenCloneRecloneRequired',
  CONFLICT: 'settings.voiceServiceChanged',
};

/** The codes of an adapter that mean what one of `errors` says. */
const COMMON_CODES: Readonly<Record<string, string>> = {
  QWEN_VC_CONFIG_MISSING: 'MODEL_CONFIG_INVALID',
  QWEN_VC_ENDPOINT_INVALID: 'INVALID_URL',
  QWEN_VC_TIMEOUT: 'PROVIDER_UNREACHABLE',
  QWEN_VC_TRANSPORT_ERROR: 'PROVIDER_UNREACHABLE',
  QWEN_VC_RESPONSE_JSON_INVALID: 'UPSTREAM_ERROR',
  QWEN_VC_RESPONSE_VOICE_MISSING: 'UPSTREAM_ERROR',
  QWEN_VC_VOICE_NOT_FOUND: 'UPSTREAM_ERROR',
};

/** What a service's bare HTTP refusal means; for any other status it says nothing. */
function httpRefusalCode(status: number): string | undefined {
  if (status === 401 || status === 403) return 'PROVIDER_AUTH_FAILED';
  if (status === 429) return 'RATE_LIMITED';
  return status >= 500 ? 'UPSTREAM_ERROR' : undefined;
}

function commonCode(error: unknown, code: string | undefined): string | undefined {
  if (code === 'QWEN_VC_HTTP_ERROR' && error instanceof RuntimeApiError) {
    return httpRefusalCode(error.status);
  }
  return code && (COMMON_CODES[code] ?? code);
}

/**
 * What the user is told when a voice could not be made, listed or deleted: a
 * sentence by the error's code, which says what to change, or `fallbackKey`.
 */
export function voiceFailureText(
  t: Translate,
  error: unknown,
  fallbackKey: string,
  values: { minSeconds?: number; provider?: string } = {},
): string {
  const code =
    error instanceof InvalidReferenceAudioError || error instanceof ReferenceSampleError
      ? error.code
      : speechErrorCode(error);
  const host = hostErrorText(t, code);
  if (host) return host;
  const sentence = code && VOICE_SENTENCES[code];
  return sentence
    ? t(sentence, values)
    : errorText(t, commonCode(error, code), fallbackKey, values);
}
