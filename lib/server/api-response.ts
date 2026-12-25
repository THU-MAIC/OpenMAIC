import { providerActionRequired } from './llm-error-response';
import { ModelAuthorizationError } from './model-config/model-authorization';
import type { ErrorCode, HostErrorCode } from '@/runtime/contract/schema/error-codes';
import { NextResponse } from 'next/server';

export const API_ERROR_CODES = {
  MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD',
  MISSING_API_KEY: 'MISSING_API_KEY',
  MISSING_PROVIDER: 'MISSING_PROVIDER',
  MISSING_MODEL: 'MISSING_MODEL',
  MODEL_CONFIG_INVALID: 'MODEL_CONFIG_INVALID',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  INVALID_REQUEST: 'INVALID_REQUEST',
  CREATE_REFUSED: 'CREATE_REFUSED',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  ASSET_NOT_FOUND: 'ASSET_NOT_FOUND',
  ASSET_QUOTA_EXCEEDED: 'ASSET_QUOTA_EXCEEDED',
  PROVIDER_ACTION_REQUIRED: 'PROVIDER_ACTION_REQUIRED',
  PROVIDER_DISABLED: 'PROVIDER_DISABLED',
  VOXCPM_AUTO_VOICE_REQUIRES_CONTEXT: 'VOXCPM_AUTO_VOICE_REQUIRES_CONTEXT',
  INVALID_URL: 'INVALID_URL',
  REDIRECT_NOT_ALLOWED: 'REDIRECT_NOT_ALLOWED',
  TOO_MANY_REDIRECTS: 'TOO_MANY_REDIRECTS',
  CONTENT_SENSITIVE: 'CONTENT_SENSITIVE',
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  RATE_LIMITED: 'RATE_LIMITED',
  TTS_VOICE_UNAVAILABLE: 'TTS_VOICE_UNAVAILABLE',
  CROSS_ORIGIN_REFUSED: 'CROSS_ORIGIN_REFUSED',
  CONCURRENT_COPY_LIMIT: 'CONCURRENT_COPY_LIMIT',
  COURSE_GENERATING: 'COURSE_GENERATING',
  PBL_COPY_UNSUPPORTED: 'PBL_COPY_UNSUPPORTED',
  AGENT_UNAVAILABLE: 'AGENT_UNAVAILABLE',
  QWEN_VC_CONFIG_MISSING: 'QWEN_VC_CONFIG_MISSING',
  QWEN_VC_ENDPOINT_INVALID: 'QWEN_VC_ENDPOINT_INVALID',
  QWEN_VC_HTTP_ERROR: 'QWEN_VC_HTTP_ERROR',
  QWEN_VC_TIMEOUT: 'QWEN_VC_TIMEOUT',
  QWEN_VC_TRANSPORT_ERROR: 'QWEN_VC_TRANSPORT_ERROR',
  QWEN_VC_RESPONSE_JSON_INVALID: 'QWEN_VC_RESPONSE_JSON_INVALID',
  QWEN_VC_RESPONSE_VOICE_MISSING: 'QWEN_VC_RESPONSE_VOICE_MISSING',
  QWEN_VC_RESPONSE_AUDIO_URL_MISSING: 'QWEN_VC_RESPONSE_AUDIO_URL_MISSING',
  QWEN_VC_AUDIO_URL_INVALID: 'QWEN_VC_AUDIO_URL_INVALID',
  QWEN_VC_AUDIO_DOWNLOAD_FAILED: 'QWEN_VC_AUDIO_DOWNLOAD_FAILED',
  QWEN_VC_AUDIO_TOO_LARGE: 'QWEN_VC_AUDIO_TOO_LARGE',
  QWEN_VC_AUDIO_EMPTY: 'QWEN_VC_AUDIO_EMPTY',
  QWEN_VC_VOICE_NOT_FOUND: 'QWEN_VC_VOICE_NOT_FOUND',
  QWEN_VC_RECLONE_REQUIRED: 'QWEN_VC_RECLONE_REQUIRED',
  QWEN_VC_VOICE_REJECTED: 'QWEN_VC_VOICE_REJECTED',
  QWEN_VC_VOICE_PROCESSING: 'QWEN_VC_VOICE_PROCESSING',
  QWEN_VC_BOOTSTRAP_UNSUPPORTED: 'QWEN_VC_BOOTSTRAP_UNSUPPORTED',
  QWEN_VC_REFERENCE_AUDIO_INVALID: 'QWEN_VC_REFERENCE_AUDIO_INVALID',
  QWEN_TTS_ERROR: 'QWEN_TTS_ERROR',
  TTS_INVALID_RESPONSE: 'TTS_INVALID_RESPONSE',
  GENERATION_FAILED: 'GENERATION_FAILED',
  TRANSCRIPTION_FAILED: 'TRANSCRIPTION_FAILED',
  ASR_INPUT_TOO_LARGE: 'ASR_INPUT_TOO_LARGE',
  PARSE_FAILED: 'PARSE_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  ACTIVE_RUN_LIMIT: 'ACTIVE_RUN_LIMIT',
  RUN_STATE_CONFLICT: 'RUN_STATE_CONFLICT',
  RUNTIME_UNAVAILABLE: 'RUNTIME_UNAVAILABLE',
} as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

export interface ApiErrorBody {
  success: false;
  errorCode: ApiErrorCode | ErrorCode | HostErrorCode;
  error: string;
  details?: string;
  reason?: string;
  messageKey?: string;
}

export function apiError(
  code: ApiErrorBody['errorCode'],
  status: number,
  error: string,
  details?: string,
  reason?: string,
  messageKey?: string,
): NextResponse<ApiErrorBody> {
  return NextResponse.json(
    {
      success: false as const,
      errorCode: code,
      error,
      ...(details ? { details } : {}),
      ...(reason ? { reason } : {}),
      ...(messageKey ? { messageKey } : {}),
    },
    { status },
  );
}

export function apiSuccess<T extends Record<string, unknown>>(data: T, status = 200): NextResponse {
  return NextResponse.json({ success: true, ...data }, { status });
}

/** A stable response for a model refused before provider access. */
export function modelAuthorizationResponse(error: unknown): NextResponse<ApiErrorBody> | undefined {
  if (error instanceof ModelAuthorizationError) {
    return apiError(error.code, error.httpStatus, error.message);
  }
  return undefined;
}

/** The response for a provider failure the user can act on (`ProviderActionRequiredError`). */
export function providerActionResponse(error: unknown): NextResponse<ApiErrorBody> | undefined {
  const failure = providerActionRequired(error);
  if (failure)
    return apiError(
      'PROVIDER_ACTION_REQUIRED',
      failure.statusCode,
      failure.message,
      undefined,
      failure.reason,
      failure.messageKey,
    );
}
