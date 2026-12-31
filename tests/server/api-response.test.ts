import { RetryError } from 'ai';
import { expect, it } from 'vitest';
import {
  apiError,
  apiSuccess,
  modelAuthorizationResponse,
  providerActionResponse,
} from '@/lib/server/api-response';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { ERROR_CODES, hostErrorCode } from '@/runtime/contract/schema/error-codes';
import english from '@/lib/i18n/locales/en-US.json';

it('serializes only populated error fields across code registries', async () => {
  for (const code of ['INVALID_URL', 'OWNER_BUSY', hostErrorCode('CUSTOM_QUOTA')] as const) {
    const response = apiError(code, 403, 'Blocked', '', '', '');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, errorCode: code, error: 'Blocked' });
  }
  expect(await apiError('INVALID_URL', 400, 'Bad URL', 'Port').json()).toMatchObject({
    details: 'Port',
  });
});
it('sets success and the requested HTTP status', async () => {
  for (const status of [undefined, 201]) {
    const res = apiSuccess({ id: 'sample' }, status);
    expect(res.status).toBe(status ?? 200);
    expect(await res.json()).toEqual({ success: true, id: 'sample' });
  }
});
it('recognizes model authorization failures without exposing credentials', async () => {
  expect(modelAuthorizationResponse(new Error())).toBeUndefined();
  const res = modelAuthorizationResponse(new ModelAuthorizationError());
  expect(res?.status).toBe(403);
  expect(await res?.json()).toEqual({
    success: false,
    errorCode: 'PROVIDER_DISABLED',
    error: 'This model is not authorized for server-managed credentials',
  });
});
it('unwraps provider actions through retry and cause links', async () => {
  const action = new ProviderActionRequiredError('Sign in', {
    statusCode: 402,
    reason: 'reauth-required',
    messageKey: 'errors.reauth',
  });
  const retry = new RetryError({
    reason: 'maxRetriesExceeded',
    message: 'retry',
    errors: [new Error('wrapped', { cause: action })],
  });
  const res = providerActionResponse(retry);
  expect(res?.status).toBe(402);
  expect(await res?.json()).toEqual({
    success: false,
    errorCode: 'PROVIDER_ACTION_REQUIRED',
    error: 'Sign in',
    reason: 'reauth-required',
    messageKey: 'errors.reauth',
  });
  const cycle = new Error();
  cycle.cause = cycle;
  expect(providerActionResponse(cycle)).toBeUndefined();
});
it('classifies runtime errors and supplies dedicated copy where required', () => {
  for (const [code, kind] of Object.entries(ERROR_CODES)) {
    expect(['copy', 'generic']).toContain(kind);
    if (kind === 'copy') expect(english.errors).toHaveProperty(code);
  }
});
