import { addressed, hidingConnections } from '@/lib/server/connection-text';
import { retiredProviderFieldsResponse } from '@/lib/server/retired-provider-fields';
import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import type { PDFProviderId } from '@/lib/pdf/types';
import type { ParsedPdfContent } from '@/lib/types/pdf';
import { documentArtifactToParsedPdfContent, extractDocument } from '@/lib/document';
import { createLogger } from '@/lib/logger';
import { apiError } from '@/lib/server/api-response';
import { jsonChunks } from '@/lib/server/json-chunks';
import { isSelfContainedExtractor } from '@/lib/server/material-extraction/services';
import { checkClientDocumentExtractorBaseUrl } from '@/lib/server/client-extractor-endpoint';
import {
  mediaResolutionResponse,
  resolveMediaSlot,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import {
  requestWorkspaceId,
  SlotDisabledError,
  SlotUnassignedError,
} from '@/lib/server/model-config/runtime';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';
const log = createLogger('Parse PDF');

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handle(req));
}

async function handle(req: NextRequest): Promise<Response> {
  let pdfFileName: string | undefined;
  let resolvedProviderId: string | undefined;
  try {
    const contentType = req.headers.get('content-type') || '';
    if (!contentType.includes('multipart/form-data')) {
      log.error('Invalid Content-Type for PDF upload:', contentType);
      return apiError(
        'INVALID_REQUEST',
        400,
        `Invalid Content-Type: expected multipart/form-data, got "${contentType}"`,
      );
    }

    const formData = await req.formData();
    const providerIds = formData.getAll('providerId');
    const onlySelfContainedExtractors = providerIds.every(
      (id) => typeof id === 'string' && (!id.trim() || isSelfContainedExtractor(id)),
    );
    const retired = retiredProviderFieldsResponse(formData, [
      'apiKey',
      'baseUrl',
      ...(!onlySelfContainedExtractors ? ['providerId'] : []),
    ]);
    if (retired) return retired;
    const pdfFile = formData.get('pdf') as File | null;
    const providerId = formData.get('providerId') as PDFProviderId | null;

    if (!pdfFile) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'No PDF file provided');
    }

    pdfFileName = pdfFile?.name;
    // Use the configured document service or fall back to the local parser.
    // An explicit self-contained extractor (local parsing) needs no service
    // and sends the file nowhere, whatever the slot names.
    const selfContained = providerId && isSelfContainedExtractor(providerId) ? providerId : null;
    let service: MediaConnection | undefined;
    try {
      if (!selfContained)
        service = await resolveMediaSlot('document', {
          workspaceId: await requestWorkspaceId(req),
        });
    } catch (error) {
      if (!(error instanceof SlotDisabledError || error instanceof SlotUnassignedError)) {
        const refused = mediaResolutionResponse(error, 'Document parsing');
        if (refused) return refused;
        throw error;
      }
    }
    if (service && !service.managed && service.baseUrl && service.origin === 'configuration') {
      const checked = await checkClientDocumentExtractorBaseUrl(
        service.providerId as PDFProviderId,
        service.baseUrl,
      );
      if (!checked.ok) return apiError('INVALID_URL', 403, checked.message);
      service = { ...service, baseUrl: checked.baseUrl };
    }
    resolvedProviderId = selfContained ?? service?.providerId ?? 'unpdf';
    const config = {
      providerId: resolvedProviderId as PDFProviderId,
      ...(service?.apiKey ? { apiKey: service.apiKey } : {}),
      ...(service?.baseUrl ? { baseUrl: service.baseUrl } : {}),
      ...(service?.credentials?.accessKeyId
        ? {
            accessKeyId: service.credentials.accessKeyId,
            accessKeySecret: service.credentials.accessKeySecret,
          }
        : {}),
      managed: service ? service.managed : true,
    };

    // Convert PDF to buffer
    const arrayBuffer = await pdfFile.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Route the existing PDF API through the document extraction boundary.
    const connections = service ? [addressed('document', service.providerId, service)] : [];
    const artifact = await hidingConnections(connections, () =>
      extractDocument({
        buffer,
        fileName: pdfFile.name,
        fileSize: pdfFile.size,
        mimeType: 'application/pdf',
        // A closed page needs no answer.
        config: { ...config, signal: req.signal },
      }),
    );
    const result = documentArtifactToParsedPdfContent(artifact);

    // Add file metadata
    const resultWithMetadata: ParsedPdfContent = {
      ...result,
      metadata: {
        ...result.metadata,
        pageCount: result.metadata?.pageCount ?? 0, // Ensure pageCount is always a number
        fileName: pdfFile.name,
        fileSize: pdfFile.size,
      },
    };

    // Every image is in here three times: written piece by piece.
    return new Response(
      Readable.toWeb(
        Readable.from(jsonChunks({ success: true, data: resultWithMetadata })),
      ) as ReadableStream<Uint8Array>,
      { headers: { 'content-type': 'application/json' } },
    );
  } catch (error) {
    log.error(
      `PDF parsing failed [provider=${resolvedProviderId ?? 'unknown'}, file="${pdfFileName ?? 'unknown'}"]:`,
      error,
    );
    return apiError('PARSE_FAILED', 500, error instanceof Error ? error.message : 'Unknown error');
  }
}
