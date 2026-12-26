/**
 * Speech as the browser calls it: the `speech` operations of the Runtime
 * contract, which the web server forwards under `/api/v1`. The model settings
 * name the service, model and key on the server.
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type SynthesizedSpeech,
  type SynthesizeSpeechBody,
  type TranscribeBody,
  type Transcription,
} from '@/runtime/contract/generated/sdk';
import { MAX_RECORDING_BYTES } from '@/lib/audio/wav-validate';
import { createLogger } from '@/lib/logger';
import { courseHeader } from '@/lib/service-course';

const log = createLogger('Speech');

/** No token: the web server resolves the owner from the page's own identity. */
const runtimeFor = (courseId?: string) =>
  createRuntimeClient({
    baseUrl: '/api',
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), ...courseHeader(courseId) },
        credentials: 'include',
        cache: 'no-store',
      }),
  });

export const speechRuntime = runtimeFor();

/** The code of a refusal; undefined for any other failure, such as a lost connection. */
export function speechErrorCode(error: unknown): string | undefined {
  return error instanceof RuntimeApiError ? error.code : undefined;
}

const MAX_METADATA_ENTRIES = 16;
const MAX_METADATA_NAME = 64;
const MAX_METADATA_VALUE = 256;

/**
 * What of a host's fields the contract takes. The rest is left out: a call must
 * not fail over them, and half an id would relate it to the wrong record.
 */
function hostMetadata(
  fields: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  const entries = Object.entries(fields ?? {});
  const taken = entries
    .filter(
      ([name, value]) =>
        typeof value === 'string' &&
        name.length <= MAX_METADATA_NAME &&
        value.length <= MAX_METADATA_VALUE,
    )
    .slice(0, MAX_METADATA_ENTRIES);
  if (taken.length < entries.length) {
    log.warn(`Left out ${entries.length - taken.length} host fields over the limits`);
  }
  return taken.length > 0 ? Object.fromEntries(taken) : undefined;
}

/** The fastest speech the contract takes; the browser's own speech goes further. */
const MAX_SPEED = 4;

/**
 * Speak a text, for the course `courseId` when one is open. A refusal has its
 * code as `errorCode`, by which callers choose what follows.
 */
export async function synthesizeSpeech(
  body: SynthesizeSpeechBody,
  signal?: AbortSignal,
  courseId?: string,
): Promise<SynthesizedSpeech> {
  const speed = body.speed && Math.min(body.speed, MAX_SPEED);
  const metadata = hostMetadata(body.metadata);
  try {
    return await runtimeFor(courseId).synthesizeSpeech(
      { body: { ...body, speed, metadata } },
      { signal },
    );
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) throw error;
    throw Object.assign(error, { errorCode: error.code });
  }
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('Failed to read the recording'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/** Write down what a recording says. One too large for any service is not sent. */
export async function transcribeRecording(
  recording: Blob,
  request: Pick<TranscribeBody, 'fileName' | 'language' | 'preview' | 'metadata'>,
  signal?: AbortSignal,
  courseId?: string,
): Promise<Transcription> {
  if (recording.size > MAX_RECORDING_BYTES) {
    throw new RuntimeApiError(413, 'ASR_INPUT_TOO_LARGE', 'The recording is too large');
  }
  return runtimeFor(courseId).transcribe(
    {
      body: {
        audio: await blobToBase64(recording),
        mimeType: recording.type || 'application/octet-stream',
        ...request,
        metadata: hostMetadata(request.metadata),
      },
    },
    { signal },
  );
}
