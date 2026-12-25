import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';

/**
 * Per-file byte caps of an upload: media (audio/video) files cap at `maxUploadBytes`, documents/images at
 * `min(maxDocumentBytes, maxUploadBytes)`. Read when an upload is registered and by the
 * classroom generation capabilities endpoint, which advertises them.
 */
export const MATERIAL_MEDIA_UPLOAD_LIMIT = agentRuntimeConfig.maxUploadBytes;
export const MATERIAL_DOCUMENT_UPLOAD_LIMIT = Math.min(
  agentRuntimeConfig.maxDocumentBytes,
  agentRuntimeConfig.maxUploadBytes,
);
