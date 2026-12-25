/**
 * The error code of a failed step of a generation, and of a failed turn of the
 * agent: what the call behind it answered, by its HTTP status and the type of
 * the error, never by its text.
 */
import { isPlanConnectionExpired } from '@/lib/server/connection-text';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { audioFailureKind, AudioProviderError } from '@/lib/audio/provider-error';
import {
  isUpstreamQuotaExhausted,
  isUpstreamUnreachable,
  providerActionRequired,
  upstreamHttpStatus,
} from '@/lib/server/llm-error-response';
import { ModelConfigurationError } from '@/lib/server/model-config/llm';
import { SlotDisabledError, SlotUnassignedError } from '@/lib/server/model-config/runtime';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import { WebSearchConfigError } from '@/lib/server/web-search-config';

import {
  hostErrorCode,
  type ErrorCode,
  type HostErrorCode,
} from '@/runtime/contract/schema/error-codes';

import { StepRefusal } from '../steps/context';
import { StepTimeoutError } from './deadline';

/** The code `AssetStorageFullError` carries (`@/lib/server/store-generated-asset`). */
const ASSET_STORAGE_FULL_CODE = 'ASSET_STORAGE_FULL';

/** Public codes include adapter-owned actionable failures; never raw provider bodies. */
export type RunFailureErrorCode = RunFailureCode['errorCode'];

export interface RunFailureCode {
  errorCode: ErrorCode | HostErrorCode;
  /** Overrides a wrapper message with the adapter-authored recovery instruction. */
  message?: string;
  /** The translation of an adapter-authored recovery message, when available. */
  messageKey?: string;
  /**
   * Status used to classify the failure. A provider HTTP status when the
   * failure carries one. `TTSRateLimitError` contributes 429 as a classifier
   * sentinel even when the provider answered HTTP 200 with a rate-limit
   * business code; it is not that wire status.
   */
  statusCode?: number;
}

/** The provider's own refusals the user can do something about, by HTTP status. */
const PROVIDER_REFUSALS: Partial<Record<number, ErrorCode>> = {
  401: 'PROVIDER_AUTH_FAILED',
  403: 'PROVIDER_AUTH_FAILED',
  404: 'PROVIDER_NOT_FOUND',
  429: 'RATE_LIMITED',
};

export function runFailureCode(error: unknown): RunFailureCode {
  // A service call the host refused: its own code and words.
  const refusal = serviceCallRefusal(error);
  if (refusal) {
    return {
      errorCode: hostErrorCode(refusal.code),
      statusCode: refusal.status,
      message: refusal.message,
    };
  }
  if (error instanceof AudioProviderError && error.audioFailureKind === 'voice-incompatible')
    return { errorCode: hostErrorCode(error.code), statusCode: error.httpStatus };
  if (error instanceof ModelAuthorizationError)
    return { errorCode: error.code, statusCode: error.httpStatus };
  if (error instanceof ModelConfigurationError || error instanceof WebSearchConfigError) {
    return { errorCode: error.code };
  }
  if (error instanceof SlotDisabledError) return { errorCode: 'PROVIDER_DISABLED' };
  if (error instanceof SlotUnassignedError) return { errorCode: 'MODEL_CONFIG_INVALID' };
  // A step that refused its own output (no usable content): the content and
  // actions routes answer it as GENERATION_FAILED.
  if (error instanceof StepRefusal) return { errorCode: 'GENERATION_FAILED' };
  // The owner's asset pool had no room. Matched on the declared code rather
  // than the class, like the tools that report it: the code is the part that
  // survives another module realm. It keeps the code the browser's media
  // failure table already reads, and 507, the status the upload route answers.
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === ASSET_STORAGE_FULL_CODE
  )
    return { errorCode: 'ASSET_QUOTA_EXCEEDED', statusCode: 507 };
  const provider = providerActionRequired(error);
  if (provider)
    return {
      errorCode: 'PROVIDER_ACTION_REQUIRED',
      statusCode: provider.statusCode,
      message: provider.message,
      ...(provider.messageKey ? { messageKey: provider.messageKey } : {}),
    };
  const status = upstreamHttpStatus(error);
  // The provider account's plan or balance, not the owner's quota: a host's
  // own quota failure has the code its `classifyFailure` answers.
  if (isUpstreamQuotaExhausted(error)) {
    return {
      errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
      ...(status !== undefined ? { statusCode: status } : {}),
    };
  }
  // A model that never answered in time is the same to the user as one that
  // cannot be reached.
  if (error instanceof StepTimeoutError || isUpstreamUnreachable(error)) {
    return {
      errorCode: 'PROVIDER_UNREACHABLE',
      ...(status !== undefined ? { statusCode: status } : {}),
    };
  }
  if (isPlanConnectionExpired(error))
    return { errorCode: 'PLAN_CONNECTION_EXPIRED', statusCode: status };
  if (status !== undefined) {
    return { errorCode: PROVIDER_REFUSALS[status] ?? 'UPSTREAM_ERROR', statusCode: status };
  }
  return { errorCode: 'INTERNAL_ERROR' };
}

/**
 * Whether a TTS failure in `narrateScene` requires user or workspace action
 * before the run may continue, rather than degrading the clip to unvoiced:
 * - an incompatible saved voice (`AudioProviderError` with
 *   `voice-incompatible`, e.g. `QWEN_VC_RECLONE_REQUIRED`),
 * - provider plan/balance exhaustion (`PROVIDER_QUOTA_EXHAUSTED`),
 * - adapter-reported account actions (`PROVIDER_ACTION_REQUIRED`),
 * - workspace model authorization refusals (`ModelAuthorizationError`),
 * - a service call the host refused.
 */
export function isActionableNarrationFailure(error: unknown): boolean {
  if (serviceCallRefusal(error)) return true;
  if (audioFailureKind(error) === 'voice-incompatible') return true;
  if (error instanceof ModelAuthorizationError) return true;
  const code = runFailureCode(error).errorCode;
  return code === 'PROVIDER_QUOTA_EXHAUSTED' || code === 'PROVIDER_ACTION_REQUIRED';
}
