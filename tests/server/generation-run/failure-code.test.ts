import { AudioProviderError } from '@/lib/audio/provider-error';
import { QwenVoiceCloneError } from '@/lib/audio/qwen-voice-clone';
import { APICallError, RetryError } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  isActionableNarrationFailure,
  runFailureCode,
} from '@/lib/server/generation/run/failure-code';
import { hideConnections, type CallConnection } from '@/lib/server/connection-text';
import { OLIVE_API_BASE_URL } from '@/lib/config/olive';
import { StepTimeoutError } from '@/lib/server/generation/run/deadline';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import { ModelConfigurationError } from '@/lib/server/model-config/llm';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { ProviderQuotaExhaustedError } from '@/lib/server/provider-quota';
import { AssetStorageFullError } from '@/lib/server/store-generated-asset';

function providerError(statusCode: number, body?: unknown) {
  return new APICallError({
    message: 'provider said no',
    url: 'https://provider.example/v1/chat',
    requestBodyValues: {},
    statusCode,
    responseBody: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('run failure codes', () => {
  it('preserves adapter-owned incompatibility codes without knowing the vendor', () => {
    expect(
      runFailureCode(new AudioProviderError('EXAMPLE_RECREATE', 409, 'voice-incompatible')),
    ).toEqual({ errorCode: 'EXAMPLE_RECREATE', statusCode: 409 });
    expect(runFailureCode(new AudioProviderError('EXAMPLE_TIMEOUT', 504, 'timeout'))).toEqual(
      runFailureCode(new QwenVoiceCloneError('QWEN_VC_TIMEOUT', 504)),
    );
    expect(
      runFailureCode(
        Object.assign(new Error('untrusted'), {
          code: 'EXAMPLE_RECREATE',
          audioFailureKind: 'voice-incompatible',
          httpStatus: 409,
        }),
      ),
    ).not.toHaveProperty('errorCode', 'EXAMPLE_RECREATE');
  });

  it('preserves the actionable reclone code instead of classifying it as a generic upstream error', () => {
    expect(runFailureCode(new QwenVoiceCloneError('QWEN_VC_RECLONE_REQUIRED', 409))).toEqual({
      errorCode: 'QWEN_VC_RECLONE_REQUIRED',
      statusCode: 409,
    });
  });

  it.each([
    'insufficient_quota',
    'credit_balance_exhausted',
    'organization_usage_limit_exceeded',
    'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded',
  ])('distinguishes the explicit %s quota code from temporary throttling', (code) => {
    expect(runFailureCode(providerError(429, { error: { code } }))).toEqual({
      errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
      statusCode: 429,
    });
  });

  it('recognizes the quota type in the SDK parsed error data', () => {
    const error = new APICallError({
      message: 'provider said no',
      url: 'https://provider.example/v1/chat',
      requestBodyValues: {},
      statusCode: 429,
      data: { error: { type: 'insufficient_quota', code: null } },
    });
    expect(runFailureCode(error)).toEqual({
      errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
      statusCode: 429,
    });
  });

  it.each([1008, 2056])(
    'leaves a vendor-native code (%s) to its adapter, not the shared classification',
    (status_code) => {
      expect(runFailureCode(providerError(400, { base_resp: { status_code } }))).toEqual({
        errorCode: 'UPSTREAM_ERROR',
        statusCode: 400,
      });
    },
  );

  it('recognizes an adapter’s quota error, thrown or as the cause of the error it throws', () => {
    const quota = new ProviderQuotaExhaustedError('Example', 'Example API error (4711): no credit');
    expect(runFailureCode(quota)).toEqual({ errorCode: 'PROVIDER_QUOTA_EXHAUSTED' });
    expect(runFailureCode(new Error('Example rate limit exceeded', { cause: quota }))).toEqual({
      errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
    });
  });

  // A stream reports its error as a part, which the SDK passes on as it came.
  it.each([
    [
      'a Chat Completions stream error',
      { message: 'No credit', type: 'insufficient_quota', code: 'insufficient_quota' },
    ],
    [
      'a Responses error event',
      { type: 'error', sequence_number: 0, message: 'No credit', code: 'insufficient_quota' },
    ],
    [
      'a Responses response.failed event',
      {
        type: 'response.failed',
        sequence_number: 0,
        response: { error: { message: 'No credit', code: 'insufficient_quota' } },
      },
    ],
  ])('recognizes the quota code in %s', (_label, part) => {
    expect(runFailureCode(new Error('stream failed', { cause: part }))).toEqual({
      errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
    });
  });

  it.each([
    ['a failed response without an error', { type: 'response.failed', response: { error: null } }],
    [
      'a rate-limit error event',
      { type: 'error', message: 'Slow down', code: 'rate_limit_exceeded' },
    ],
  ])('does not read %s as a quota refusal', (_label, part) => {
    expect(runFailureCode(new Error('stream failed', { cause: part }))).toEqual({
      errorCode: 'INTERNAL_ERROR',
    });
  });

  it('keeps the quota classification through SDK retries and an outer cause', () => {
    const retry = new RetryError({
      message: 'retry attempts exhausted',
      reason: 'maxRetriesExceeded',
      errors: [providerError(503), providerError(429, { error: { code: 'insufficient_quota' } })],
    });
    expect(runFailureCode(new Error('generation failed', { cause: retry }))).toEqual({
      errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
      statusCode: 429,
    });
  });

  it('reports the last retry failure, not an earlier quota error', () => {
    const retry = new RetryError({
      message: 'retry attempts exhausted',
      reason: 'maxRetriesExceeded',
      errors: [providerError(429, { error: { code: 'insufficient_quota' } }), providerError(503)],
    });
    expect(runFailureCode(retry)).toEqual({ errorCode: 'UPSTREAM_ERROR', statusCode: 503 });
  });

  it.each([
    { error: { code: 'rate_limit_exceeded' } },
    { error: { code: 'RESOURCE_EXHAUSTED' } },
    { error: { message: 'quota exceeded; try again later' } },
    { error: { message: 'insufficient balance (1008)' } },
    { base_resp: { status_code: 1002 } },
    { base_resp: { status_code: 1039 } },
    { code: 2056 },
    null,
  ])('does not infer plan exhaustion from an ambiguous 429 body: %j', (body) => {
    expect(runFailureCode(providerError(429, body))).toEqual({
      errorCode: 'RATE_LIMITED',
      statusCode: 429,
    });
  });

  it('keeps malformed and non-JSON provider responses as ordinary upstream failures', () => {
    const error = providerError(429);
    Object.assign(error, { responseBody: '<html>quota exceeded</html>' });
    expect(runFailureCode(error)).toEqual({ errorCode: 'RATE_LIMITED', statusCode: 429 });
  });

  it('answer a failure with the code the classic routes answered it with', () => {
    expect(runFailureCode(providerError(429))).toEqual({
      errorCode: 'RATE_LIMITED',
      statusCode: 429,
    });
    expect(runFailureCode(providerError(503))).toEqual({
      errorCode: 'UPSTREAM_ERROR',
      statusCode: 503,
    });
    for (const [status, errorCode] of [
      [401, 'PROVIDER_AUTH_FAILED'],
      [403, 'PROVIDER_AUTH_FAILED'],
      [404, 'PROVIDER_NOT_FOUND'],
    ] as const) {
      expect(runFailureCode(providerError(status))).toEqual({ errorCode, statusCode: status });
    }
    expect(runFailureCode(new StepRefusal('no-content', 'nothing usable'))).toEqual({
      errorCode: 'GENERATION_FAILED',
    });
    expect(runFailureCode(new ModelConfigurationError('MISSING_API_KEY', 'no key'))).toEqual({
      errorCode: 'MISSING_API_KEY',
    });
    expect(runFailureCode(new Error('socket hang up'))).toEqual({ errorCode: 'INTERNAL_ERROR' });
  });

  it('tells the expired connection of a plan from a refused key', () => {
    const plan = { apiKey: 'account-token', baseUrl: OLIVE_API_BASE_URL };
    const other = { apiKey: 'other-key', baseUrl: 'https://provider.example/v1' };
    const refused = (url: string, statusCode = 401) =>
      new APICallError({ message: 'refused', url, requestBodyValues: {}, statusCode });
    const codeOf = (error: Error, connections: CallConnection[]) =>
      runFailureCode(new Error('step failed', { cause: hideConnections(error, connections) }))
        .errorCode;

    expect(codeOf(refused(`${plan.baseUrl}/chat/completions`), [plan])).toBe(
      'PLAN_CONNECTION_EXPIRED',
    );
    expect(codeOf(refused(`${plan.baseUrl}/chat/completions`), [plan, other])).toBe(
      'PLAN_CONNECTION_EXPIRED',
    );
    // An image, a video and a search carry the status only.
    expect(codeOf(Object.assign(new Error('refused'), { statusCode: 401 }), [plan])).toBe(
      'PLAN_CONNECTION_EXPIRED',
    );
    // The fallback refused its own key; the account may lack a right (403).
    expect(codeOf(refused(`${other.baseUrl}/chat/completions`), [plan, other])).toBe(
      'PROVIDER_AUTH_FAILED',
    );
    expect(codeOf(refused(`${plan.baseUrl}/chat/completions`, 403), [plan])).toBe(
      'PROVIDER_AUTH_FAILED',
    );
  });

  it('tells a model service that never answered from one that answered with an error', () => {
    const unanswered = new APICallError({
      message: 'Cannot connect to API: other side closed',
      url: 'https://provider.example/v1/chat',
      requestBodyValues: {},
    });
    const retried = new RetryError({
      message: 'retry attempts exhausted',
      reason: 'maxRetriesExceeded',
      errors: [providerError(503), unanswered],
    });
    for (const error of [unanswered, new Error('outline failed', { cause: retried })]) {
      expect(runFailureCode(error)).toMatchObject({ errorCode: 'PROVIDER_UNREACHABLE' });
    }
    expect(runFailureCode(new StepTimeoutError('outline', 1000))).toEqual({
      errorCode: 'PROVIDER_UNREACHABLE',
      statusCode: 504,
    });
  });

  it('flags only actionable narration failures to pause the run', () => {
    const actionRequired = new ProviderActionRequiredError('Review account usage', {
      statusCode: 429,
    });
    expect(
      isActionableNarrationFailure(new QwenVoiceCloneError('QWEN_VC_RECLONE_REQUIRED', 409)),
    ).toBe(true);
    expect(
      isActionableNarrationFailure(
        new AudioProviderError('EXAMPLE_RECREATE', 409, 'voice-incompatible'),
      ),
    ).toBe(true);
    expect(
      isActionableNarrationFailure(new ProviderQuotaExhaustedError('Example', 'no credit')),
    ).toBe(true);
    expect(
      isActionableNarrationFailure(providerError(429, { error: { code: 'insufficient_quota' } })),
    ).toBe(true);
    expect(isActionableNarrationFailure(actionRequired)).toBe(true);
    expect(isActionableNarrationFailure(new Error('wrapped', { cause: actionRequired }))).toBe(
      true,
    );
    expect(isActionableNarrationFailure(new ModelAuthorizationError())).toBe(true);

    expect(isActionableNarrationFailure(new QwenVoiceCloneError('QWEN_VC_TIMEOUT', 504))).toBe(
      false,
    );
    expect(isActionableNarrationFailure(new QwenVoiceCloneError('QWEN_VC_HTTP_ERROR', 503))).toBe(
      false,
    );
    expect(
      isActionableNarrationFailure(new AudioProviderError('EXAMPLE_TIMEOUT', 504, 'timeout')),
    ).toBe(false);
    expect(isActionableNarrationFailure(providerError(400))).toBe(false);
    expect(
      isActionableNarrationFailure(providerError(429, { error: { code: 'rate_limit_exceeded' } })),
    ).toBe(false);
    expect(isActionableNarrationFailure(providerError(503))).toBe(false);
    expect(isActionableNarrationFailure(new StepRefusal('no-content', 'empty'))).toBe(false);
    expect(isActionableNarrationFailure(new Error('socket hang up'))).toBe(false);
  });

  it('reports a full asset pool with the quota code and 507, by its declared code', () => {
    const full = { errorCode: 'ASSET_QUOTA_EXCEEDED', statusCode: 507 };
    expect(runFailureCode(new AssetStorageFullError())).toEqual(full);
    // Another module realm fails `instanceof`; the code still names it.
    expect(
      runFailureCode(Object.assign(new Error('full'), { code: 'ASSET_STORAGE_FULL' })),
    ).toEqual(full);
    // Any other code on a plain error stays an internal error.
    expect(runFailureCode(Object.assign(new Error('other'), { code: 'ETC' }))).toEqual({
      errorCode: 'INTERNAL_ERROR',
    });
    expect(isActionableNarrationFailure(new AssetStorageFullError())).toBe(false);
  });
});
