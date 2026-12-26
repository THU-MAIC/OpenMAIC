/**
 * What every call to the speech service shares: which service it goes to, the
 * recording it was sent, and what may be said and logged of a failure.
 */
import { hostErrorCode, type ErrorCode, type HostErrorCode } from '@/runtime/contract';
import type { ApiErrorBody } from '@/lib/server/api-response';
import { MAX_RECORDING_BYTES } from '@/lib/audio/wav-validate';
import { getSlot } from '@/lib/config/model-slots';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  mediaConnectionFor,
  resolveMediaSlot,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import {
  principalWorkspaceId,
  savedProviderTarget,
  StaleWorkspaceSettingsError,
} from '@/lib/server/model-config/runtime';
import { savedProviderRef, savedProviderResponse } from '@/lib/server/model-config/saved-provider';

/** A call that is refused or failed, as the caller is told. */
export class SpeechRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | HostErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SpeechRefusal';
  }
}

export const SPEECH_SERVICE = {
  tts: 'Text to speech',
  asr: 'Speech recognition',
} as const;

/** The refusal of a service that cannot be resolved, with the texts the web routes give. */
export async function resolutionRefusal(
  error: unknown,
  slot: keyof typeof SPEECH_SERVICE,
): Promise<SpeechRefusal | undefined> {
  if (error instanceof StaleWorkspaceSettingsError) {
    return new SpeechRefusal(409, 'CONFLICT', error.message);
  }
  const response = savedProviderResponse(error, SPEECH_SERVICE[slot]);
  if (!response) return undefined;
  const { errorCode, error: message } = (await response.json()) as ApiErrorBody;
  return new SpeechRefusal(response.status, hostErrorCode(errorCode), message);
}

/** The service the owner's settings chose, or the saved one the settings try out. */
export async function speechConnection(
  principal: OwnerPrincipal,
  slot: keyof typeof SPEECH_SERVICE,
  {
    preview,
    expectedRevision,
  }: { preview?: { provider: string; model?: string }; expectedRevision?: number },
): Promise<MediaConnection> {
  const workspaceId = await principalWorkspaceId(principal);
  try {
    const ref = savedProviderRef(preview?.provider, preview?.model);
    return ref
      ? await mediaConnectionFor(
          slot,
          await savedProviderTarget(ref, getSlot(slot).capability, workspaceId),
        )
      : await resolveMediaSlot(slot, { workspaceId, expectedRevision });
  } catch (error) {
    throw (await resolutionRefusal(error, slot)) ?? error;
  }
}

/** The bytes of a recording; refuses what is not base64, or too large for any service. */
export function decodeRecording(audio: string): Buffer<ArrayBuffer> {
  const end = audio.endsWith('==') ? -2 : audio.endsWith('=') ? -1 : audio.length;
  if (audio.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(audio.slice(0, end))) {
    throw new SpeechRefusal(400, 'INVALID_REQUEST', 'The recording is not valid base64');
  }
  const bytes = Buffer.from(audio, 'base64');
  if (bytes.byteLength > MAX_RECORDING_BYTES) {
    throw new SpeechRefusal(
      413,
      'ASR_INPUT_TOO_LARGE',
      `A recording may be at most ${MAX_RECORDING_BYTES / 1024 / 1024} MiB`,
    );
  }
  return bytes;
}

/** Shorter values are parts of ordinary words. */
const MIN_ECHO_LENGTH = 4;

/**
 * A failure as one log line. A service may repeat what it was sent in its
 * answer: the line ends where a text or recording of the call begins.
 */
export function loggedFailure(error: unknown, sent: readonly (string | undefined)[]): string {
  let line = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  for (const value of sent) {
    const start = value?.trim().slice(0, 24) ?? '';
    if (start.length < MIN_ECHO_LENGTH) continue;
    const quoted = JSON.stringify(start).slice(1, -1);
    const ascii = quoted.replace(
      /[^\x20-\x7e]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    for (const form of [start, quoted, ascii]) {
      const at = line.indexOf(form);
      if (at >= 0) line = `${line.slice(0, at)}[…]`;
    }
  }
  return line;
}
