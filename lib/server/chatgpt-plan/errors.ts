import 'server-only';

import { APICallError } from 'ai';

import {
  CHATGPT_PLAN_FAILURES,
  CHATGPT_PLAN_PROVIDER_ID,
  type ChatGPTPlanErrorCode,
  type ChatGPTPlanMessageKey,
} from '@/lib/chatgpt-plan/shared';
import en from '@/lib/i18n/locales/en-US.json';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';
import { ProviderQuotaExhaustedError } from '@/lib/server/provider-quota';

/** The English text of a plan message: its en-US entry, the one translations start from. */
const english = (key: ChatGPTPlanMessageKey) => en.settings.chatgptPlan[key];

/**
 * A failure of the ChatGPT connection itself. Its message is the English text
 * of the code's message (`CHATGPT_PLAN_FAILURES`); settings and the callback
 * page show the translation.
 */
export class ChatGPTPlanError extends Error {
  constructor(
    readonly code: ChatGPTPlanErrorCode,
    options?: ErrorOptions,
  ) {
    super(english(CHATGPT_PLAN_FAILURES[code].key), options);
    this.name = 'ChatGPTPlanError';
  }
}

/** The HTTP status a route answers a connection failure with. */
export function connectionErrorStatus(error: ChatGPTPlanError): number {
  return CHATGPT_PLAN_FAILURES[error.code].status;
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

/** The assigned model is not one the connected account offers (any longer). */
export function modelUnavailableError(): ProviderActionRequiredError {
  return actionRequired(english('modelUnavailable'), 400, 'model-unavailable', 'modelUnavailable');
}

/** A connection failure met while sending a model request. */
export function connectionCallError(error: ChatGPTPlanError, url: string): APICallError {
  const { status, key } = CHATGPT_PLAN_FAILURES[error.code];
  return new APICallError({
    message: error.message,
    url,
    requestBodyValues: {},
    statusCode: status,
    isRetryable: error.code === 'upstream',
    cause: actionRequired(error.message, status, error.code, key, error),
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

/** How a failure surfaces: its status, retry policy and message (`settings.chatgptPlan`). */
interface PlanRule {
  status: number;
  retryable: boolean;
  key: ChatGPTPlanMessageKey;
  /** Shown after the message, such as the HTTP status of an unclassified failure. */
  detail?: string;
  quota?: true;
}

const USAGE_LIMIT: PlanRule = { status: 429, retryable: false, quota: true, key: 'usageLimit' };
const TEMPORARILY_UNAVAILABLE: PlanRule = { status: 503, retryable: true, key: 'errorFailed' };
const UNSUPPORTED: PlanRule = { status: 400, retryable: false, key: 'requestUnsupported' };

// Plan usage codes without their `subscription_sharing_` (or legacy
// `subscription_sharing_v2_`) prefix.
const PLAN_RULES: Record<string, PlanRule> = {
  usage_limit_exceeded: USAGE_LIMIT,
  workplace_individual_usage_limit_exceeded: USAGE_LIMIT,
  usage_unavailable: TEMPORARILY_UNAVAILABLE,
  user_unavailable: TEMPORARILY_UNAVAILABLE,
  user_not_eligible: { status: 403, retryable: false, key: 'accountIneligible' },
  unsupported_capability: UNSUPPORTED,
  route_not_supported: { ...UNSUPPORTED, status: 403 },
  invalid_user: { status: 401, retryable: false, key: 'accountUnconfirmed' },
};
const PLAN_ACCESS_DENIED: PlanRule = { status: 403, retryable: false, key: 'accountIneligible' };
const REQUEST_TOO_LARGE: PlanRule = { status: 413, retryable: false, key: 'requestTooLarge' };

/** Reported when a response stream ends before a terminal event. */
export const ENDED_EARLY = 'openmaic_stream_ended_early';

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
  if (code === 'openmaic_invalid_model_list') {
    return { status: 502, retryable: false, key: 'modelUnavailable', detail: 'invalid model list' };
  }
  if (code === 'response_incomplete') {
    return { status: 502, retryable: false, key: 'errorFailed', detail: 'response incomplete' };
  }
  if (status === 413) return REQUEST_TOO_LARGE;
  if (code === ENDED_EARLY) {
    return { status: 502, retryable: true, key: 'errorFailed', detail: 'response ended early' };
  }
  if (status === undefined) {
    // Reported inside a stream that had started: no HTTP status to keep.
    return {
      status: 502,
      retryable: /server_error|rate_limit|overloaded|timeout|unavailable/.test(code ?? ''),
      key: 'errorFailed',
      ...(code && SAFE_TOKEN.test(code) ? { detail: code } : {}),
    };
  }
  return {
    status,
    retryable: status === 408 || status === 409 || status === 429 || status >= 500,
    key: 'errorFailed',
    detail: `HTTP ${status}`,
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
  let message = english(rule.key);
  if (rule.detail) message += ` (${rule.detail})`;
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
      rule.key,
      // An exhausted usage limit is also a quota refusal for the shared classification.
      rule.quota
        ? new ProviderQuotaExhaustedError(CHATGPT_PLAN_PROVIDER_ID, english(rule.key))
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
