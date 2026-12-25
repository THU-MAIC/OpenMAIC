/**
 * How a host is asked before something is accepted: a message to the agent
 * (`./session-turn.ts`) and an upload (`./upload.ts`). Neither what is asked
 * nor what is logged holds anything the owner wrote.
 */
import { PRINCIPAL_HEADER } from '@/runtime/contract';
import { KEY_SCOPE_HEADER } from '@/runtime/server/service-key';
import { createLogger } from '@/lib/logger';
import { withinAdmissionTimeout } from '@/lib/server/host-hook-admission';
import { validHostAttributes } from '@/lib/server/host-hook-attributes';

import { decisionOf, refusalOf } from './runtime';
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

const CREDENTIAL_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  PRINCIPAL_HEADER,
  KEY_SCOPE_HEADER,
];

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
 * The attributes the host answers with. Throws {@link HostRefusedError} for a
 * refusal, and with `failed` for a host that failed to answer.
 */
export async function askHost(
  hook: string,
  ask: () => Promise<unknown>,
  failed: { code: string; message: string },
): Promise<GenerationRunAttributes> {
  try {
    const decision = decisionOf(await withinAdmissionTimeout(ask, hook), hook);
    if (decision.allow) return validHostAttributes(decision.attributes, hook);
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
