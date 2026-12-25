/**
 * What the user is told of a generation that paused or a turn of the agent
 * that failed: what happened, by its code; what to do about it; and the text
 * of the service or the host, under "Details".
 */
import { plain } from './output';

export interface Failure {
  readonly message?: unknown;
  readonly errorCode?: unknown;
}

const IN_SETTINGS = 'in the settings of the web app';

/** The problem as the end of a sentence, and what to do about it. */
const FAILURES: Record<string, readonly [problem: string, remedy?: string]> = {
  MISSING_API_KEY: ['no API key is configured for the service', `Add it ${IN_SETTINGS}`],
  MODEL_CONFIG_INVALID: ['the model configuration is invalid', `Check it ${IN_SETTINGS}`],
  INVALID_URL: ['the API address is invalid', `Check it ${IN_SETTINGS}`],
  PROVIDER_DISABLED: ['the model is unavailable', `Select another one ${IN_SETTINGS}`],
  PROVIDER_AUTH_FAILED: ['the model service rejected the API key', `Check it ${IN_SETTINGS}`],
  PLAN_CONNECTION_EXPIRED: [
    'the connection to the plan has expired',
    `Reconnect it ${IN_SETTINGS}`,
  ],
  PROVIDER_NOT_FOUND: [
    'the model service could not find the model or the API address',
    `Check the model name and the API address ${IN_SETTINGS}`,
  ],
  PROVIDER_UNREACHABLE: [
    'could not connect to the model service',
    `Check the network and the API address ${IN_SETTINGS}`,
  ],
  PROVIDER_QUOTA_EXHAUSTED: [
    'the quota of the model service is used up',
    'Check the plan or the balance of its account',
  ],
  RATE_LIMITED: ['the model service received too many requests', 'Wait a moment'],
  UPSTREAM_ERROR: ['the model service returned an error'],
  CONTEXT_BUDGET_EXCEEDED: [
    'the conversation is too long for the model',
    'Start a new one with: openmaic sessions new "..."',
  ],
};

const knownOf = ({ errorCode }: Failure) =>
  typeof errorCode === 'string' && Object.hasOwn(FAILURES, errorCode)
    ? FAILURES[errorCode]
    : undefined;

/** What happened, with its code; `general` for a code without words here, such as a host's. */
export function problemText(failure: Failure, general: string): string {
  const code = plain(failure.errorCode);
  return `${knownOf(failure)?.[0] ?? general}${code ? ` (${code})` : ''}`;
}

export const remedyText = (failure: Failure): string | undefined => knownOf(failure)?.[1];

/** What the service or the host said, or nothing. */
export function detailsText({ message }: Failure): string | undefined {
  const text = plain(message);
  return text ? `Details: ${text}` : undefined;
}
