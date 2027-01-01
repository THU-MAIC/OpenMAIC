import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import { documentArtifactToParsedPdfContent, extractDocument } from '@/lib/document';
import { createLogger } from '@/lib/logger';
import type { PDFProviderId } from '@/lib/pdf/types';
import { apiError } from '@/lib/server/api-response';
import { checkClientDocumentExtractorBaseUrl } from '@/lib/server/client-extractor-endpoint';
import { addressed, hidingConnections } from '@/lib/server/connection-text';
import { jsonChunks } from '@/lib/server/json-chunks';
import { isSelfContainedExtractor } from '@/lib/server/material-extraction/services';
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
import { retiredProviderFieldsResponse } from '@/lib/server/retired-provider-fields';
import { withRequestServiceCaller } from '@/lib/server/service-calls/request';
import type { ParsedPdfContent } from '@/lib/types/pdf';

const logger = createLogger('Parse PDF');

const FALLBACK_PDF_PROVIDER: PDFProviderId = 'unpdf';

type ResolvedDocumentConnection =
  | { ok: true; connection?: MediaConnection }
  | { ok: false; response: Response };

function hasOnlySelfContainedProviderIds(values: FormDataEntryValue[]): boolean {
  return values.every(
    (entry) => typeof entry === 'string' && (!entry.trim() || isSelfContainedExtractor(entry)),
  );
}

async function resolveDocumentConnection(
  req: NextRequest,
  selfContainedProviderId: PDFProviderId | null,
): Promise<ResolvedDocumentConnection> {
  if (selfContainedProviderId) {
    return { ok: true, connection: undefined };
  }

  let connection: MediaConnection | undefined;
  try {
    connection = await resolveMediaSlot('document', {
      workspaceId: await requestWorkspaceId(req),
    });
  } catch (error) {
    if (!(error instanceof SlotDisabledError || error instanceof SlotUnassignedError)) {
      const refusal = mediaResolutionResponse(error, 'Document parsing');
      if (refusal) {
        return { ok: false, response: refusal };
      }
      throw error;
    }
  }

  if (
    connection &&
    !connection.managed &&
    connection.baseUrl &&
    connection.origin === 'configuration'
  ) {
    const verification = await checkClientDocumentExtractorBaseUrl(
      connection.providerId as PDFProviderId,
      connection.baseUrl,
    );
    if (!verification.ok) {
      return { ok: false, response: apiError('INVALID_URL', 403, verification.message) };
    }
    connection = { ...connection, baseUrl: verification.baseUrl };
  }

  return { ok: true, connection };
}

function buildExtractorConfig(
  providerId: PDFProviderId,
  connection: MediaConnection | undefined,
  signal: AbortSignal,
) {
  return {
    providerId,
    ...(connection?.apiKey ? { apiKey: connection.apiKey } : {}),
    ...(connection?.baseUrl ? { baseUrl: connection.baseUrl } : {}),
    ...(connection?.credentials?.accessKeyId
      ? {
          accessKeyId: connection.credentials.accessKeyId,
          accessKeySecret: connection.credentials.accessKeySecret,
        }
      : {}),
    managed: connection ? connection.managed : true,
    signal,
  };
}

function streamJsonResponse(payload: unknown): Response {
  const stream = Readable.toWeb(Readable.from(jsonChunks(payload))) as ReadableStream<Uint8Array>;
  return new Response(stream, {
    headers: { 'content-type': 'application/json' },
  });
}

async function handleParsePdf(req: NextRequest): Promise<Response> {
  let uploadedFileName: string | undefined;
  let activeProviderId: string | undefined;

  try {
    const contentType = req.headers.get('content-type') ?? '';
    if (!contentType.includes('multipart/form-data')) {
      logger.error('Invalid Content-Type for PDF upload:', contentType);
      return apiError(
        'INVALID_REQUEST',
        400,
        `Invalid Content-Type: expected multipart/form-data, got "${contentType}"`,
      );
    }

    const formData = await req.formData();
    const allowProviderIdField = hasOnlySelfContainedProviderIds(formData.getAll('providerId'));
    const retiredFields = allowProviderIdField
      ? ['apiKey', 'baseUrl']
      : ['apiKey', 'baseUrl', 'providerId'];
    const retiredResponse = retiredProviderFieldsResponse(formData, retiredFields);
    if (retiredResponse) {
      return retiredResponse;
    }

    const pdfFile = formData.get('pdf') as File | null;
    if (!pdfFile) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'No PDF file provided');
    }

    uploadedFileName = pdfFile.name;
    const requestedProviderId = formData.get('providerId') as PDFProviderId | null;
    const selfContainedProviderId =
      requestedProviderId && isSelfContainedExtractor(requestedProviderId)
        ? requestedProviderId
        : null;

    const resolved = await resolveDocumentConnection(req, selfContainedProviderId);
    if (!resolved.ok) {
      return resolved.response;
    }

    const connection = resolved.connection;
    const providerId = (selfContainedProviderId ??
      connection?.providerId ??
      FALLBACK_PDF_PROVIDER) as PDFProviderId;
    activeProviderId = providerId;

    const fileBuffer = Buffer.from(await pdfFile.arrayBuffer());
    const extractorConfig = buildExtractorConfig(providerId, connection, req.signal);
    const activeConnections = connection
      ? [addressed('document', connection.providerId, connection)]
      : [];

    const artifact = await hidingConnections(activeConnections, () =>
      extractDocument({
        buffer: fileBuffer,
        fileName: pdfFile.name,
        fileSize: pdfFile.size,
        mimeType: 'application/pdf',
        config: extractorConfig,
      }),
    );

    const parsed = documentArtifactToParsedPdfContent(artifact);
    const responseData: ParsedPdfContent = {
      ...parsed,
      metadata: {
        ...parsed.metadata,
        pageCount: parsed.metadata?.pageCount ?? 0,
        fileName: pdfFile.name,
        fileSize: pdfFile.size,
      },
    };

    return streamJsonResponse({ success: true, data: responseData });
  } catch (error) {
    logger.error(
      `PDF parsing failed [provider=${activeProviderId ?? 'unknown'}, file="${uploadedFileName ?? 'unknown'}"]:`,
      error,
    );
    return apiError('PARSE_FAILED', 500, error instanceof Error ? error.message : 'Unknown error');
  }
}

export function POST(req: NextRequest) {
  return withRequestServiceCaller(req, () => handleParsePdf(req));
}
