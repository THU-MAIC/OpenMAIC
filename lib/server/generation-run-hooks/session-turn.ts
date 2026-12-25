/**
 * How the conversation commands call `authorizeSessionTurn`
 * (`lib/server/sessions/commands.ts`).
 */
import { askHost, withoutCredentials } from './admission';
import { getGenerationRunHooks } from './registry';
import type { GenerationRunAttributes, SessionTurnContext } from './types';

export const asksAboutSessionTurns = (): boolean =>
  getGenerationRunHooks().authorizeSessionTurn !== undefined;

/**
 * Ask the host whether the owner may have the agent take this turn. Answers
 * the attributes to keep with the message; throws `HostRefusedError` otherwise.
 */
export async function admitSessionTurn(
  context: SessionTurnContext,
): Promise<GenerationRunAttributes> {
  const { authorizeSessionTurn, name } = getGenerationRunHooks();
  if (!authorizeSessionTurn) return {};
  const asked = { ...context, headers: withoutCredentials(context.headers) };
  return askHost(`authorizeSessionTurn (${name})`, async () => authorizeSessionTurn(asked), {
    code: 'TURN_CHECK_FAILED',
    message:
      'The server could not check whether this message may be sent. Nothing was sent. Try again.',
  });
}
