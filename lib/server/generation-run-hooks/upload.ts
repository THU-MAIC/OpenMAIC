/**
 * How the registration of an upload calls `authorizeUpload`
 * (`lib/server/materials/keyed-commands.ts`, `lib/server/course-import/commands.ts`).
 */
import { askHost, withoutCredentials } from './admission';
import { getGenerationRunHooks } from './registry';
import type { GenerationRunAttributes, UploadContext } from './types';

export const asksAboutUploads = (): boolean =>
  getGenerationRunHooks().authorizeUpload !== undefined;

/**
 * Ask the host whether the owner may upload this file. Answers the attributes
 * to keep with the material; throws `HostRefusedError` otherwise.
 */
export async function admitUpload(context: UploadContext): Promise<GenerationRunAttributes> {
  const { authorizeUpload, name } = getGenerationRunHooks();
  if (!authorizeUpload) return {};
  const asked = { ...context, headers: withoutCredentials(context.headers) };
  return askHost(`authorizeUpload (${name})`, async () => authorizeUpload(asked), {
    code: 'UPLOAD_CHECK_FAILED',
    message:
      'The server could not check whether this file may be uploaded. Nothing was uploaded. Try again.',
  });
}
