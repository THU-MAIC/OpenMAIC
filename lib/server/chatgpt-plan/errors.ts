import 'server-only';

import { APICallError } from 'ai';

import {
  CHATGPT_PLAN_ERROR_KEYS,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_USAGE_SETTINGS_URL,
  type ChatGPTPlanMessageKey,
} from '@/lib/chatgpt-plan/shared';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { ProviderQuotaExhaustedError } from '@/lib/server/provider-quota';

/**
 * Failures of the ChatGPT connection itself. Each code has a fixed message;
 * the settings UI shows its own localized text for the code.
 */
export type ChatGPTPlanErrorCode =
  /** The provider is off here (`availability.ts`). */
  | 'unavailable'
  | 'disconnect-first'
  | 'not-connected'
  /** Signed in without allowing plan usage on the consent screen. */
  | 'sharing-disabled'
  /** The connection expired or was revoked; signing in again restores it. */
  | 'reauth-required'
  /** No sign-in is waiting for this callback: it expired or was completed. */
  | 'sign-in-expired'
  | 'sign-in-denied'
  /** A verified sign-in belongs to a different account than the saved registration. */
  | 'account-mismatch'
  /** The pasted address is not the one this sign-in redirects to. */
  | 'invalid-callback'
  | 'sign-in-failed'
  /** OpenAI could not be reached or answered unexpectedly. */
  | 'upstream';

const MESSAGES: Record<ChatGPTPlanErrorCode, string> = {
  unavailable: 'The ChatGPT plan provider is not available on this installation.',
  'disconnect-first': 'Disconnect the current ChatGPT account before forgetting its registration.',
  'not-connected': 'Connect a ChatGPT account in settings to use this provider.',
  'sharing-disabled':
    'The connected ChatGPT account has not allowed plan usage in OpenMAIC. Sign in again and allow it.',
  'reauth-required': 'The ChatGPT connection has expired. Sign in again in settings.',
  'sign-in-expired': 'This sign-in has expired or was already completed. Start a new one.',
  'sign-in-denied': 'The ChatGPT sign-in was cancelled.',
  'account-mismatch':
    'This registration belongs to another ChatGPT account. Sign in with that account or choose “Use a different account” in OpenMAIC settings after disconnecting.',
  'invalid-callback': 'That address does not belong to this sign-in. Paste the full address.',
  'sign-in-failed': 'The ChatGPT sign-in could not be completed. Try again.',
  upstream: 'ChatGPT could not be reached. Try again shortly.',
};

export class ChatGPTPlanError extends Error {
  /** Preferred language carried by a consumed sign-in, including a denied one. */
  locale?: import('@/lib/i18n/types').Locale;

  constructor(
    readonly code: ChatGPTPlanErrorCode,
    options?: ErrorOptions,
  ) {
    super(MESSAGES[code], options);
    this.name = 'ChatGPTPlanError';
  }
}

const CONNECTION_STATUS: Record<ChatGPTPlanErrorCode, number> = {
  unavailable: 403,
  'disconnect-first': 409,
  'not-connected': 401,
  'sharing-disabled': 403,
  'reauth-required': 401,
  'sign-in-expired': 400,
  'sign-in-denied': 400,
  'account-mismatch': 409,
  'invalid-callback': 400,
  'sign-in-failed': 502,
  upstream: 502,
};

/** The HTTP status a route answers a connection failure with. */
export function connectionErrorStatus(error: ChatGPTPlanError): number {
  return CONNECTION_STATUS[error.code];
}

/** The cause that lets routes and runs show a failure's fixed message, or its translation. */
function actionRequired(
  message: string,
  statusCode: number,
  reason: string | undefined,
  key: ChatGPTPlanMessageKey | undefined,
  cause?: unknown,
): ProviderActionRequiredError {
  return new ProviderActionRequiredError(
    message,
    { statusCode, reason, messageKey: key ? `settings.chatgptPlan.${key}` : undefined },
    cause === undefined ? undefined : { cause },
  );
}

/** A connection failure met while sending a model request. */
export function connectionCallError(error: ChatGPTPlanError, url: string): APICallError {
  const statusCode = CONNECTION_STATUS[error.code];
  return new APICallError({
    message: error.message,
    url,
    requestBodyValues: {},
    statusCode,
    isRetryable: error.code === 'upstream',
    cause: actionRequired(
      error.message,
      statusCode,
      error.code,
      CHATGPT_PLAN_ERROR_KEYS[error.code],
      error,
    ),
  });
}

/** What an inference endpoint reported, read from its body or stream frame. */
export interface UpstreamFailure {
  /** HTTP status; absent for a failure reported inside a stream. */
  status?: number;
  code?: string;
  /** For an unsupported capability: the request field it concerns. */
  param?: string;
  requestId?: string;
}

interface PlanRule {
  status: number;
  retryable: boolean;
  message: string;
  quota?: true;
  messageKey?: ChatGPTPlanMessageKey;
}

const USAGE_LIMIT: PlanRule = {
  status: 429,
  retryable: false,
  quota: true,
  messageKey: 'usageLimit',
  message: `This app has reached its usage limit on your ChatGPT plan. Review the limit at ${CHATGPT_USAGE_SETTINGS_URL}.`,
};
const TEMPORARILY_UNAVAILABLE: PlanRule = {
  status: 503,
  messageKey: 'errorFailed',
  retryable: true,
  message: 'ChatGPT plan usage is temporarily unavailable. Try again shortly.',
};

// Plan usage codes without their `subscription_sharing_` (or legacy
// `subscription_sharing_v2_`) prefix.
const PLAN_RULES: Record<string, PlanRule> = {
  usage_limit_exceeded: USAGE_LIMIT,
  workplace_individual_usage_limit_exceeded: USAGE_LIMIT,
  usage_unavailable: TEMPORARILY_UNAVAILABLE,
  user_unavailable: TEMPORARILY_UNAVAILABLE,
  user_not_eligible: {
    status: 403,
    messageKey: 'accountIneligible',
    retryable: false,
    message: 'This ChatGPT account cannot use its plan in other apps.',
  },
  unsupported_capability: {
    status: 400,
    messageKey: 'requestUnsupported',
    retryable: false,
    message: 'ChatGPT plan usage does not support part of this request.',
  },
  route_not_supported: {
    status: 403,
    messageKey: 'requestUnsupported',
    retryable: false,
    message: 'ChatGPT plan usage does not support this request.',
  },
  invalid_user: {
    status: 401,
    messageKey: 'reauthRequired',
    retryable: false,
    message:
      'ChatGPT could not confirm the connected account. Try again; if this continues, sign in again in settings.',
  },
};
const PLAN_ACCESS_DENIED: PlanRule = {
  status: 403,
  messageKey: 'accountIneligible',
  retryable: false,
  message: 'ChatGPT plan usage is not available for this account right now.',
};
const REQUEST_TOO_LARGE: PlanRule = {
  status: 413,
  messageKey: 'requestTooLarge',
  retryable: false,
  message:
    'This request is too large for ChatGPT plan usage. Try a shorter conversation or fewer attachments.',
};

/** Reported when a response stream ends before a terminal event. */
export const ENDED_EARLY = 'openmaic_stream_ended_early';
const ENDED_EARLY_RULE: PlanRule = {
  status: 502,
  retryable: true,
  message: 'ChatGPT ended the response before it was complete. Try again.',
};

const SAFE_TOKEN = /^[A-Za-z0-9_.:[\]-]{1,128}$/;

function planRule(code: string | undefined): PlanRule | undefined {
  if (!code) return undefined;
  const plan = /^subscription_sharing_(?:v2_)?(.+)$/.exec(code);
  if (plan) return PLAN_RULES[plan[1]!];
  return code.startsWith('chatpass_') ? PLAN_ACCESS_DENIED : undefined;
}

/** Whether the failure is one of plan usage's own codes (not a token problem). */
export function isPlanUsageFailure(failure: UpstreamFailure): boolean {
  return planRule(failure.code) !== undefined;
}

function genericRule({ status, code }: UpstreamFailure): PlanRule {
  if (code === 'openmaic_invalid_model_list')
    return {
      status: 502,
      messageKey: 'modelUnavailable',
      retryable: false,
      message: 'ChatGPT returned an invalid model list. Refresh the model list in settings.',
    };
  if (code === 'response_incomplete')
    return {
      status: 502,
      retryable: false,
      message: 'The ChatGPT response was incomplete. Try again.',
    };
  if (status === 413) return REQUEST_TOO_LARGE;
  if (code === ENDED_EARLY) return ENDED_EARLY_RULE;
  if (status === undefined) {
    // Reported inside a stream that had started: no HTTP status to keep.
    return {
      status: 502,
      retryable: /server_error|rate_limit|overloaded|timeout|unavailable/.test(code ?? ''),
      message: 'The ChatGPT plan request failed.',
    };
  }
  return {
    status,
    retryable: status === 408 || status === 409 || status === 429 || status >= 500,
    message: `The ChatGPT plan request failed (HTTP ${status}).`,
  };
}

/**
 * The error an inference failure surfaces as. The message is fixed text, never
 * the server's (it can echo the request); the request ID is kept for support.
 * An exhausted plan limit is reported as a quota refusal and stops the call.
 */
export function planCallError(
  failure: UpstreamFailure,
  request: { url: string; requestBodyValues?: unknown },
): APICallError {
  const plan = planRule(failure.code);
  const rule = plan ?? genericRule(failure);
  let message = rule.message;
  if (failure.code?.endsWith('unsupported_capability') && SAFE_TOKEN.test(failure.param ?? '')) {
    message += ` (unsupported: ${failure.param})`;
  }
  if (failure.requestId && SAFE_TOKEN.test(failure.requestId)) {
    message += ` Request ID: ${failure.requestId}.`;
  }
  return new APICallError({
    message,
    url: request.url,
    requestBodyValues: request.requestBodyValues ?? {},
    statusCode: rule.status,
    isRetryable: rule.retryable,
    data: { code: failure.code },
    cause: actionRequired(
      message,
      rule.status,
      plan && SAFE_TOKEN.test(failure.code ?? '') ? failure.code : undefined,
      rule.messageKey,
      // An exhausted usage limit is also a quota refusal for the shared classification.
      rule.quota
        ? new ProviderQuotaExhaustedError(CHATGPT_PLAN_PROVIDER_ID, rule.message)
        : undefined,
    ),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Read a failure from an error body (`{ error: { code, param } }`, or an
 * admission error's `{ detail }`) or from a stream frame (`error`, or the
 * `response.error` of `response.failed`).
 */
export function failureFrom(body: unknown): Pick<UpstreamFailure, 'code' | 'param'> {
  if (!isRecord(body)) return {};
  const nested =
    body.type === 'response.failed' && isRecord(body.response) ? body.response.error : body.error;
  const source = isRecord(nested) ? nested : isRecord(body.detail) ? body.detail : body;
  const code =
    typeof source.code === 'string'
      ? source.code
      : typeof body.detail === 'string' && /^[a-z0-9_]+$/.test(body.detail)
        ? body.detail
        : undefined;
  return {
    ...(code ? { code } : {}),
    ...(typeof source.param === 'string' ? { param: source.param } : {}),
  };
}
