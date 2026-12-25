/**
 * How the conversation commands call `authorizeSessionTurn`
 * (`lib/server/sessions/commands.ts`). Neither what is asked nor what is
 * logged holds anything the owner wrote.
 */
import { PRINCIPAL_HEADER } from '@/runtime/contract';
import { KEY_SCOPE_HEADER } from '@/runtime/server/service-key';
import { createLogger } from '@/lib/logger';
import { withinAdmissionTimeout } from '@/lib/server/host-hook-admission';
import { isPlainObject, validHostAttributes } from '@/lib/server/host-hook-attributes';

import { getGenerationRunHooks } from './registry';
import { refusalOf } from './runtime';
import type { GenerationRunAttributes, SessionTurnContext } from './types';

const log = createLogger('GenerationRunHooks');

/** A longer refusal is cut: it is shown in a notice and on a terminal. */
export const MAX_REFUSAL_MESSAGE_LENGTH = 300;

/** The turn was not admitted; the caller answers with this. */
export class SessionTurnRefusedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Headers = new Headers(),
  ) {
    super(message);
    this.name = 'SessionTurnRefusedError';
  }
}

const CREDENTIAL_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  PRINCIPAL_HEADER,
  KEY_SCOPE_HEADER,
];

function withoutCredentials(headers: Headers): Headers {
  const kept = new Headers(headers);
  for (const name of CREDENTIAL_HEADERS) kept.delete(name);
  return kept;
}

/** On one line, without control characters, and not longer than a notice can show. */
function shown(message: string): string {
  const characters = [...message.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()];
  return characters.length > MAX_REFUSAL_MESSAGE_LENGTH
    ? `${characters.slice(0, MAX_REFUSAL_MESSAGE_LENGTH - 1).join('')}…`
    : characters.join('');
}

export const asksAboutSessionTurns = (): boolean =>
  getGenerationRunHooks().authorizeSessionTurn !== undefined;

/**
 * Ask the host whether the owner may have the agent take this turn. Answers
 * the attributes to keep with the message; throws {@link SessionTurnRefusedError}
 * for a refusal, and for a host that failed to answer.
 */
export async function admitSessionTurn(
  context: SessionTurnContext,
): Promise<GenerationRunAttributes> {
  const { authorizeSessionTurn, name } = getGenerationRunHooks();
  if (!authorizeSessionTurn) return {};
  const hook = `authorizeSessionTurn (${name})`;
  try {
    const asked = { ...context, headers: withoutCredentials(context.headers) };
    const decision: unknown = await withinAdmissionTimeout(
      async () => authorizeSessionTurn(asked),
      hook,
    );
    if (!isPlainObject(decision) || typeof decision.allow !== 'boolean') {
      throw new Error(`${hook} answered something other than { allow: boolean }`);
    }
    if (decision.allow) return validHostAttributes(decision.attributes, hook);
    const { status, code, message, headers } = refusalOf(decision, hook);
    // To the web server a 401 is about its own key, and to a client a 502 or
    // 504 leaves open whether the message was sent.
    if (status === 401 || status > 499) {
      throw new Error(`${hook} refused with ${status}; a refusal is a 4xx other than 401`);
    }
    throw new SessionTurnRefusedError(status, code, shown(message), headers);
  } catch (error) {
    if (error instanceof SessionTurnRefusedError) throw error;
    log.error(`${hook} failed; nothing was sent (${context.action}):`, error);
    throw new SessionTurnRefusedError(
      500,
      'TURN_CHECK_FAILED',
      'The server could not check whether this message may be sent. Nothing was sent. Try again.',
    );
  }
}
