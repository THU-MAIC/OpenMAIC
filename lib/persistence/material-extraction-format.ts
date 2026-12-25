import {
  extractionFailureMessage,
  extractionReasonCodeOf,
  extractionReasonValuesOf,
  type MaterialExtractionReasonCode,
  type MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';

import type { OwnerMaterialExtraction, OwnerMaterialRecord } from './owner-materials';

export function libraryExtractionStatus(
  status: string | undefined,
): 'idle' | 'pending' | 'running' | 'done' | 'failed' {
  if (status === 'ready') return 'done';
  return status === 'pending' || status === 'running' || status === 'done' || status === 'failed'
    ? status
    : 'idle';
}

export function hasClassicText(record: Pick<OwnerMaterialRecord, 'extraction'>): boolean {
  return record.extraction?.status === 'ready' && Boolean(record.extraction.resultKey);
}

/** Whether a material's text and images can be read, in either format. */
export function extractionFinished(record: Pick<OwnerMaterialRecord, 'extraction'>): boolean {
  return libraryExtractionStatus(record.extraction?.status) === 'done';
}

/** Whether the host refused the material (`authorizeMaterial`). */
export function extractionRefused(record: Pick<OwnerMaterialRecord, 'extraction'>): boolean {
  const { extraction } = record;
  return extraction?.status === 'failed' && extraction.reasonCode === 'refused';
}

/** What the older format's own error codes mean in terms of the reasons shown today. */
const CLASSIC_ERROR_REASONS: Record<string, MaterialExtractionReasonCode | undefined> = {
  EXTRACTION_FAILED: undefined,
  'provider-cannot-extract': undefined,
  'unknown-provider': undefined,
  'unsupported-type': undefined,
  'endpoint-refused': undefined,
  EXTRACTION_TIMEOUT: 'service_unreachable',
  EXTRACTION_RESULT_TOO_LARGE: 'too_complex',
  MATERIAL_QUOTA_EXCEEDED: 'storage_full',
  'no-content': 'no_text_extracted',
  'service-required': 'service_unavailable',
};

/** Whether the code of a failed extraction is a host's, not one of the extraction itself. */
export function isHostExtractionCode(errorCode: string): boolean {
  return !Object.hasOwn(CLASSIC_ERROR_REASONS, errorCode);
}

/**
 * What anyone but the operator may read of a failed extraction: its reason,
 * and a fixed text for it. The text a parser or a service answered, which
 * older rows still hold, is not passed on; a host's own message is.
 */
export function publicExtractionFailure(extraction: OwnerMaterialExtraction): {
  reasonCode?: MaterialExtractionReasonCode;
  reasonValues?: MaterialExtractionReasonValues;
  errorCode: string;
  error: string;
} {
  const errorCode = extraction.errorCode ?? 'EXTRACTION_FAILED';
  const reasonCode =
    extractionReasonCodeOf(extraction.reasonCode) ??
    (Object.hasOwn(CLASSIC_ERROR_REASONS, errorCode)
      ? CLASSIC_ERROR_REASONS[errorCode]
      : undefined);
  const reasonValues = extractionReasonValuesOf(reasonCode, extraction.reasonValues);
  const hostMessage = isHostExtractionCode(errorCode) ? extraction.error : undefined;
  return {
    ...(reasonCode ? { reasonCode } : {}),
    ...(reasonValues ? { reasonValues } : {}),
    errorCode,
    error: hostMessage ?? extractionFailureMessage(reasonCode),
  };
}
