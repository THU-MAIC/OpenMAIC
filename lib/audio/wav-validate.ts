export const QWEN_REFERENCE_SAMPLE_RATE = 24_000;
export const QWEN_REFERENCE_CHANNELS = 1;
export const MIN_REFERENCE_DURATION_SECONDS = 1;
export const QWEN_MIN_REFERENCE_DURATION_SECONDS = 5;
export const MINIMAX_MIN_REFERENCE_DURATION_SECONDS = 10;
export const MAX_REFERENCE_DURATION_SECONDS = 60;
/** The most a recording may hold once decoded; a speech service may take less. */
export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;

export interface ValidatedReferenceAudio {
  durationSeconds: number;
  sampleRate: number;
  channels: number;
}

export class InvalidReferenceAudioError extends Error {
  readonly code = 'QWEN_VC_REFERENCE_AUDIO_INVALID';

  constructor(minDurationSeconds = MIN_REFERENCE_DURATION_SECONDS) {
    super(
      `Reference audio must be a 24 kHz mono PCM WAV file between ${minDurationSeconds} and ${MAX_REFERENCE_DURATION_SECONDS} seconds long`,
    );
    this.name = 'InvalidReferenceAudioError';
  }
}

/** A reference sample this browser cannot use, for a reason other than {@link InvalidReferenceAudioError}. */
export class ReferenceSampleError extends Error {
  constructor(
    readonly code: 'VOICE_SAMPLE_TOO_LARGE' | 'VOICE_SAMPLE_UNREADABLE',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ReferenceSampleError';
  }
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Validate the shared PCM WAV format and the caller's minimum duration. */
export function validateReferenceAudio(
  audio: Uint8Array,
  minDurationSeconds = MIN_REFERENCE_DURATION_SECONDS,
): ValidatedReferenceAudio {
  if (audio.byteLength < 44) throw new InvalidReferenceAudioError(minDurationSeconds);

  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  if (readAscii(audio, 0, 4) !== 'RIFF' || readAscii(audio, 8, 12) !== 'WAVE') {
    throw new InvalidReferenceAudioError(minDurationSeconds);
  }
  if (view.getUint32(4, true) + 8 !== audio.byteLength) {
    throw new InvalidReferenceAudioError(minDurationSeconds);
  }

  let offset = 12;
  let byteRate = 0;
  let blockAlign = 0;
  let dataBytes = 0;
  let sawFormat = false;

  while (offset + 8 <= audio.byteLength) {
    const chunkId = readAscii(audio, offset, offset + 4);
    const chunkBytes = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkBytes;
    if (chunkEnd > audio.byteLength) throw new InvalidReferenceAudioError(minDurationSeconds);

    if (chunkId === 'fmt ') {
      if (sawFormat || chunkBytes < 16) throw new InvalidReferenceAudioError(minDurationSeconds);
      const format = view.getUint16(chunkStart, true);
      const channels = view.getUint16(chunkStart + 2, true);
      const sampleRate = view.getUint32(chunkStart + 4, true);
      byteRate = view.getUint32(chunkStart + 8, true);
      blockAlign = view.getUint16(chunkStart + 12, true);
      const bitsPerSample = view.getUint16(chunkStart + 14, true);
      if (
        format !== 1 ||
        channels !== QWEN_REFERENCE_CHANNELS ||
        sampleRate !== QWEN_REFERENCE_SAMPLE_RATE ||
        bitsPerSample !== 16 ||
        blockAlign !== channels * 2 ||
        byteRate !== sampleRate * blockAlign
      ) {
        throw new InvalidReferenceAudioError(minDurationSeconds);
      }
      sawFormat = true;
    } else if (chunkId === 'data') {
      dataBytes += chunkBytes;
    }

    offset = chunkEnd + (chunkBytes % 2);
  }

  const durationSeconds = byteRate ? dataBytes / byteRate : 0;
  if (
    offset !== audio.byteLength ||
    !sawFormat ||
    !dataBytes ||
    !blockAlign ||
    dataBytes % blockAlign !== 0 ||
    durationSeconds < minDurationSeconds ||
    durationSeconds > MAX_REFERENCE_DURATION_SECONDS
  ) {
    throw new InvalidReferenceAudioError(minDurationSeconds);
  }

  return {
    durationSeconds,
    sampleRate: QWEN_REFERENCE_SAMPLE_RATE,
    channels: QWEN_REFERENCE_CHANNELS,
  };
}
