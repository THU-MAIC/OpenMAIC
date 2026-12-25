import type { AccountModel } from '@/lib/model-settings/account-models';
import type en from '@/lib/i18n/locales/en-US.json';

/**
 * ChatGPT plan provider (preview): what the browser and the server share.
 * The server side lives in `lib/server/chatgpt-plan`.
 */

/** The provider's registry id (`lib/ai/providers.ts`). */
export const CHATGPT_PLAN_PROVIDER_ID = 'chatgpt-plan';

/** Where the user reviews this app's usage limit or disconnects it in ChatGPT. */
export const CHATGPT_USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage';

/**
 * The OAuth redirect path. A client registered with it keeps it: only the port
 * of the loopback redirect may change between sign-ins.
 */
export const CHATGPT_PLAN_CALLBACK_PATH = '/auth/callback';

export const CHATGPT_PLAN_API = {
  status: '/api/chatgpt-plan/status',
  signIn: '/api/chatgpt-plan/sign-in',
  callback: '/api/chatgpt-plan/callback',
  notice: '/api/chatgpt-plan/notice',
  attempt: '/api/chatgpt-plan/attempt',
  forget: '/api/chatgpt-plan/forget-registration',
  disconnect: '/api/chatgpt-plan/disconnect',
  models: '/api/chatgpt-plan/models',
} as const;

/** Why the provider cannot be offered here. */
export type ChatGPTPlanUnavailableReason = 'disabled' | 'not-personal-installation';

/**
 * - `disconnected`: no account is connected.
 * - `connected`: an account is connected and allowed plan usage.
 * - `sharing-disabled`: signed in, but plan usage was not allowed on the
 *   consent screen; signing in again offers it.
 * - `reauth-required`: the connection expired or was revoked in ChatGPT.
 */
export type ChatGPTPlanConnectionState =
  | 'disconnected'
  | 'connected'
  | 'sharing-disabled'
  | 'reauth-required';

export interface ChatGPTPlanStatus {
  available: boolean;
  reason?: ChatGPTPlanUnavailableReason;
  state: ChatGPTPlanConnectionState;
  /** The verified account email, when ChatGPT returned one. */
  email?: string;
  /** Whether the one-time notice about plan usage was acknowledged. */
  noticeAcknowledged: boolean;
  /** A disconnected registration the owner may explicitly forget. */
  canForgetRegistration?: true;
}

/**
 * The result of one sign-in, including retries that leave the connection
 * unchanged. `cancelled`: the owner stopped waiting for it in settings.
 */
export type ChatGPTPlanAttemptOutcome =
  | 'pending'
  | 'connected'
  | 'sharing-disabled'
  | 'cancelled'
  | 'sign-in-expired'
  | 'sign-in-denied'
  | 'account-mismatch'
  | 'sign-in-failed'
  | 'invalid-callback';

export type ChatGPTPlanMessageKey = keyof typeof en.settings.chatgptPlan;

/** Failures of the ChatGPT connection itself; routes report the code as `reason`. */
export type ChatGPTPlanErrorCode =
  /** The provider is off here, or the caller does not own this personal installation. */
  | 'unavailable'
  | 'disconnect-first'
  | 'not-connected'
  /** Signed in without allowing plan usage on the consent screen. */
  | 'sharing-disabled'
  /** The connection expired or was revoked; signing in again restores it. */
  | 'reauth-required'
  /** No sign-in is waiting for this callback: it expired or was completed. */
  | 'sign-in-expired'
  /** The owner declined on ChatGPT's consent screen. */
  | 'sign-in-denied'
  /** A verified sign-in belongs to another account than the saved registration. */
  | 'account-mismatch'
  /** The pasted address is not the one this sign-in redirects to. */
  | 'invalid-callback'
  | 'sign-in-failed'
  /** OpenAI could not be reached or answered unexpectedly. */
  | 'upstream';

/**
 * What each connection failure answers: the status of the route and the
 * message under `settings.chatgptPlan`, whose en-US entry is also the English
 * text the server sends with it.
 */
export const CHATGPT_PLAN_FAILURES = {
  unavailable: { status: 403, key: 'unavailable' },
  'disconnect-first': { status: 409, key: 'errorDisconnectFirst' },
  'not-connected': { status: 401, key: 'connectInSettings' },
  'sharing-disabled': { status: 403, key: 'sharingDisabled' },
  'reauth-required': { status: 401, key: 'reauthRequired' },
  'sign-in-expired': { status: 400, key: 'errorExpired' },
  'sign-in-denied': { status: 400, key: 'errorDenied' },
  'account-mismatch': { status: 409, key: 'errorAccountMismatch' },
  'invalid-callback': { status: 400, key: 'errorInvalidCallback' },
  'sign-in-failed': { status: 502, key: 'errorFailed' },
  upstream: { status: 502, key: 'errorFailed' },
} as const satisfies Record<ChatGPTPlanErrorCode, { status: number; key: ChatGPTPlanMessageKey }>;

/** The message key for a failure code a route reported, if it is a connection failure. */
export function chatGPTPlanFailureKey(
  reason: string | undefined,
): ChatGPTPlanMessageKey | undefined {
  return reason !== undefined && Object.hasOwn(CHATGPT_PLAN_FAILURES, reason)
    ? CHATGPT_PLAN_FAILURES[reason as ChatGPTPlanErrorCode].key
    : undefined;
}

/**
 * A loopback sign-in completes on this server's own `127.0.0.1` callback.
 * A remote server waits for the user to paste the redirect URL.
 */
export interface ChatGPTPlanSignInStart {
  /** Settings can check or cancel this attempt without sending OAuth state. */
  attemptId: string;
  authorizationUrl: string;
  flow: 'loopback' | 'paste';
  /** Epoch ms after which the pending sign-in is discarded. */
  expiresAt: number;
}

export type ChatGPTPlanModel = AccountModel;
