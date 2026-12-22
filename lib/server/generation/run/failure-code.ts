/**
 * The error code of a failed step, as the 1.1.x generation routes answered the
 * same failure, so a client shows the same sentence for it as it did when it
 * called those routes itself.
 */
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { audioFailureKind, AudioProviderError } from '@/lib/audio/provider-error';
import {
  isUpstreamQuotaExhausted,
  providerActionRequired,
  upstreamHttpStatus,
} from '@/lib/server/llm-error-response';
import { ModelConfigurationError } from '@/lib/server/model-config/llm';
import { WebSearchConfigError } from '@/lib/server/web-search-config';

import { StepRefusal } from '../steps/context';

/** Public codes include adapter-owned actionable failures; never raw provider bodies. */
export type RunFailureErrorCode = RunFailureCode['errorCode'];

export interface RunFailureCode {
  errorCode: string;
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

export function runFailureCode(error: unknown): RunFailureCode {
  if (error instanceof AudioProviderError && error.audioFailureKind === 'voice-incompatible')
    return { errorCode: error.code, statusCode: error.httpStatus };
  if (error instanceof ModelAuthorizationError)
    return { errorCode: error.code, statusCode: error.httpStatus };
  if (error instanceof ModelConfigurationError || error instanceof WebSearchConfigError) {
    return { errorCode: error.code };
  }
  // A step that refused its own output (no usable content): the content and
  // actions routes answer it as GENERATION_FAILED.
  if (error instanceof StepRefusal) return { errorCode: 'GENERATION_FAILED' };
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
  if (status !== undefined) {
    return { errorCode: status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', statusCode: status };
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
 * - workspace model authorization refusals (`ModelAuthorizationError`).
 */
export function isActionableNarrationFailure(error: unknown): boolean {
  if (audioFailureKind(error) === 'voice-incompatible') return true;
  if (error instanceof ModelAuthorizationError) return true;
  const code = runFailureCode(error).errorCode;
  return code === 'PROVIDER_QUOTA_EXHAUSTED' || code === 'PROVIDER_ACTION_REQUIRED';
}
