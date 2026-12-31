/**
 * How a host is asked before accepting a generation start, a message, an
 * upload, an export or a teaching step. Neither what is asked nor what is
 * logged holds credentials or cookies.
 */
import { PRINCIPAL_HEADER } from '@/runtime/contract';
import { createLogger } from '@/lib/logger';
import { withinAdmissionTimeout } from '@/lib/server/host-hook-admission';
import { isPlainObject, validHostAttributes } from '@/lib/server/host-hook-attributes';

import type { GenerationRunAttributes } from './types';

const log = createLogger('GenerationRunHooks');

/** A longer refusal is cut: it is shown in a notice and on a terminal. */
export const MAX_REFUSAL_MESSAGE_LENGTH = 300;

/** The host did not let it through; the caller answers with this. */
export class HostRefusedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Headers = new Headers(),
  ) {
    super(message);
    this.name = 'HostRefusedError';
  }
}

/** The answer of `hook`; throws when it is neither an allowance nor a refusal. */
export function decisionOf(answer: unknown, hook: string): Record<string, unknown> {
  if (!isPlainObject(answer) || typeof answer.allow !== 'boolean') {
    throw new Error(`${hook} answered something other than { allow: boolean }`);
  }
  return answer;
}

/** The refusal `hook` answered; throws when it is not one a caller can be answered with. */
export function refusalOf(
  decision: Record<string, unknown>,
  hook: string,
): { status: number; code: string; message: string; headers: Headers } {
  const { status, headers } = decision;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
    throw new Error(`${hook} refused with a status that is not 400-599`);
  }
  return {
    status,
    ...reasonOf(decision, hook),
    headers: new Headers((headers as HeadersInit | undefined) ?? undefined),
  };
}

/** The code and message of the refusal `hook` answered; throws when either is missing. */
export function reasonOf(
  { code, message }: Record<string, unknown>,
  hook: string,
): { code: string; message: string } {
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
    throw new Error(`${hook} refused with a code that is not upper-case letters, digits and _`);
  }
  if (typeof message !== 'string' || !message) {
    throw new Error(`${hook} refused without a message`);
  }
  return { code, message };
}

const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie', PRINCIPAL_HEADER];

export function withoutCredentials(headers: Headers): Headers {
  const kept = new Headers(headers);
  for (const name of CREDENTIAL_HEADERS) kept.delete(name);
  return kept;
}

/** On one line, without control characters, and not longer than a notice can show. */
export function shown(message: string): string {
  const characters = [...message.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()];
  return characters.length > MAX_REFUSAL_MESSAGE_LENGTH
    ? `${characters.slice(0, MAX_REFUSAL_MESSAGE_LENGTH - 1).join('')}…`
    : characters.join('');
}

/**
 * Ask a synchronous host admission hook and parse its `allow` decision through
 * `onAllow`. Throws {@link HostRefusedError} for a valid 4xx refusal (other
 * than 401), and with `failed` (status 500) for any host fault.
 */
export async function askHostDecision<T>(
  hook: string,
  ask: () => Promise<unknown>,
  onAllow: (decision: Record<string, unknown>) => T,
  failed: { code: string; message: string },
): Promise<T> {
  try {
    const decision = decisionOf(await withinAdmissionTimeout(ask, hook), hook);
    if (decision.allow) return onAllow(decision);
    const { status, code, message, headers } = refusalOf(decision, hook);
    // To the web server a 401 is about its own key, and to a client a 502 or
    // 504 leaves open whether it was accepted.
    if (status === 401 || status > 499) {
      throw new Error(`${hook} refused with ${status}; a refusal is a 4xx other than 401`);
    }
    throw new HostRefusedError(status, code, shown(message), headers);
  } catch (error) {
    if (error instanceof HostRefusedError) throw error;
    log.error(`${hook} failed; nothing was accepted:`, error);
    throw new HostRefusedError(500, failed.code, failed.message);
  }
}

/**
 * The attributes the host answers with. Throws {@link HostRefusedError} for a
 * refusal, and with `failed` for a host that failed to answer.
 */
export function askHost(
  hook: string,
  ask: () => Promise<unknown>,
  failed: { code: string; message: string },
): Promise<GenerationRunAttributes> {
  return askHostDecision(
    hook,
    ask,
    (decision) => validHostAttributes(decision.attributes, hook),
    failed,
  );
}
