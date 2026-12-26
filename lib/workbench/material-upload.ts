/**
 * Uploads a file into the owner's library over the Runtime contract: it is
 * registered, sent in parts and completed. A request whose answer was lost is
 * sent again, so an upload goes on by itself after the connection was gone,
 * from the part it had reached. Each of them may be repeated: the commands
 * carry their key, and a part sent twice takes its own place.
 *
 * An upload that fails or is cancelled is given up on the server too, which
 * otherwise does so after a day.
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type MaterialSnapshot,
} from '@/runtime/contract/generated/sdk';
import { newCommandId } from '@/lib/utils/command-id';
import { sendParts, untilAnswered } from '@/lib/utils/resumable-upload';

import { UploadRefusedError } from './upload-refused';

/** What the server itself refuses a file for: the app says these in the reader's language. */
const OWN_REFUSALS: ReadonlySet<string> = new Set([
  'INVALID_SIZE',
  'UNSUPPORTED_TYPE',
  'MATERIAL_QUOTA_EXCEEDED',
]);

function asRefusal(error: unknown): never {
  if (!(error instanceof RuntimeApiError)) throw error;
  const { status, code, message } = error;
  // `HTTP_413` and the like: not an answer of the server, but of what is in front of it.
  const unnamed = code === `HTTP_${status}`;
  if (status >= 500 || unnamed || OWN_REFUSALS.has(code)) throw error;
  console.warn(`[materials] the upload was refused: ${code}: ${message}`);
  throw new UploadRefusedError(status, code, message);
}

/**
 * The material `file` became, as the server knows it. `onProgress` hears the
 * share of its bytes sent, 0 to 1. Rejects with an {@link UploadRefusedError},
 * the `RuntimeApiError` of another failure, or an `AbortError` when `signal`
 * cancels it.
 */
export async function uploadMaterialFile(
  file: File,
  {
    mimeType,
    onProgress,
    signal,
  }: { mimeType?: string; onProgress?: (sent: number) => void; signal?: AbortSignal } = {},
): Promise<MaterialSnapshot> {
  const runtime = createRuntimeClient({ baseUrl: '/api' });
  const request = { signal };

  const register = {
    idempotencyKey: newCommandId('upload-material'),
    body: { name: file.name, bytes: file.size, ...(mimeType ? { mimeType } : {}) },
  };
  const registered = untilAnswered(() => runtime.registerMaterial(register, request), signal);
  const { id } = (await registered.catch(asRefusal)).resource;
  try {
    const read = () => runtime.getMaterialSnapshot({ id }, request);
    const { partBytes } = (await untilAnswered(read, signal)).upload!;
    await sendParts({
      file,
      partBytes,
      send: (parts, number, body) => parts.putMaterialPart({ id, number, body }, request),
      onProgress,
      signal,
    });
    const complete = { id, idempotencyKey: newCommandId('complete-material') };
    await untilAnswered(() => runtime.completeMaterial(complete, request), signal);
    return await untilAnswered(read, signal);
  } catch (error) {
    const give = { id, idempotencyKey: newCommandId('give-up-upload') };
    void runtime.deleteMaterial(give).catch(() => undefined);
    throw error;
  }
}
