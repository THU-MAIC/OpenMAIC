/**
 * What a generation of a workspace can use on this server, and which uploads
 * it can read.
 *
 * Every fact is derived, never restated: `capabilities` is what the generation
 * pipeline itself reads; `formats` are the upload policy's formats that an
 * extractor available on this server can read (the same check a submission's
 * `materialIds` must pass); the byte caps are the upload's own limits;
 * `maxCount` and `maxTotalBytes` bound one request's `materialIds`.
 */
import {
  MAX_CLASSROOM_MATERIAL_TOTAL_BYTES,
  MAX_CLASSROOM_MATERIALS,
} from '@/lib/server/classroom-materials';
import { resolveServerGenerationCapabilities } from '@/lib/server/generation-capabilities';
import { resolveExtractableMimeTypes } from '@/lib/server/material-extraction/availability';
import {
  MATERIAL_DOCUMENT_UPLOAD_LIMIT,
  MATERIAL_MEDIA_UPLOAD_LIMIT,
} from '@/lib/server/materials/upload-limits';
import { WORKBENCH_MATERIAL_FORMATS } from '@/lib/workbench/material-upload-policy';
import type { GenerationOptions } from '@/runtime/contract/schema/usage';

/** `null`: the deployment's own settings, for a caller without a workspace. */
export async function readGenerationOptions(
  workspaceId: string | null,
): Promise<GenerationOptions> {
  const extractable = await resolveExtractableMimeTypes({
    ownerId: workspaceId ?? undefined,
    forward: false,
  });
  return {
    capabilities: await resolveServerGenerationCapabilities(workspaceId),
    materials: {
      formats: WORKBENCH_MATERIAL_FORMATS.filter((format) => extractable.has(format.mime)).map(
        (format) => ({ ...format }),
      ),
      maxCount: MAX_CLASSROOM_MATERIALS,
      maxTotalBytes: MAX_CLASSROOM_MATERIAL_TOTAL_BYTES,
      maxDocumentBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
      maxMediaBytes: MATERIAL_MEDIA_UPLOAD_LIMIT,
    },
  };
}
