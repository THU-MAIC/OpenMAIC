/** Semantics supplied by an audio adapter; callers retain their own retry policy. */
export type AudioFailureKind = 'voice-incompatible' | 'timeout';

/** Keeps provider identity/status intact without teaching orchestration vendor codes. */
export class AudioProviderError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus?: number,
    readonly audioFailureKind?: AudioFailureKind,
  ) {
    super(code);
    this.name = 'AudioProviderError';
  }
}

export function audioFailureKind(error: unknown): AudioFailureKind | undefined {
  return error instanceof AudioProviderError ? error.audioFailureKind : undefined;
}

/** Synthesis refused this voice for the active account. */
export class TTSVoiceUnavailableError extends Error {
  readonly code = 'TTS_VOICE_UNAVAILABLE';
  readonly httpStatus = 404;

  constructor() {
    super('The selected voice is unavailable for this account.');
  }
}

/** Enrollment succeeded, but the new voice cannot be bound until its owner verifies it. */
export class VoiceVerificationRequiredError extends Error {
  constructor(readonly voiceId: string) {
    super(
      'The voice was created. Complete verification with the speech provider before using it. Do not upload the sample again.',
    );
    this.name = 'VoiceVerificationRequiredError';
  }
}

/**
 * A speech service refused to make a voice for a reason the user can act on,
 * told by `code`. The message is for the log.
 */
export class VoiceRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceRefusedError';
  }
}

const REFUSALS_BY_STATUS: Partial<Record<number, string>> = {
  401: 'PROVIDER_AUTH_FAILED',
  403: 'PROVIDER_AUTH_FAILED',
  429: 'RATE_LIMITED',
};

/** The failure of a voice request the service answered with HTTP `status`. */
export function voiceHttpError(status: number, message: string): Error {
  const code = REFUSALS_BY_STATUS[status];
  return code ? new VoiceRefusedError(code, message) : new Error(message);
}

/** Also accept the existing public error returned for a missing Qwen clone. */
export function isVoiceUnavailableCode(code: unknown): boolean {
  return code === 'TTS_VOICE_UNAVAILABLE' || code === 'QWEN_VC_VOICE_NOT_FOUND';
}
