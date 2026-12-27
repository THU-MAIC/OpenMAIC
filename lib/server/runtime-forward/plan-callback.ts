/**
 * What the pages a plan's provider sends the browser back to have in common:
 * the Runtime finishes the sign-in with the address the page was opened with.
 */
import { randomUUID } from 'node:crypto';

import type { CompletedPlanSignIn, ErrorBody } from '@/runtime/contract/generated/sdk';
import { createLogger } from '@/lib/logger';

import { callRuntime, RuntimeUnavailableError } from './forward';

const log = createLogger('RuntimeForward');

/** How the sign-in ended, or why the Runtime would not say. */
export type PlanCallbackResult =
  | CompletedPlanSignIn
  | {
      outcome?: undefined;
      locale?: undefined;
      returnTo?: undefined;
      reason?: string;
      code?: string;
    };

export async function finishPlanSignIn(
  plan: string,
  request: Request,
): Promise<PlanCallbackResult> {
  try {
    const answer = await callRuntime({
      operationId: 'completePlanSignIn',
      // Nobody: the page may have been left at another host name, whose cookies
      // are not here. The `state` in the address says whose sign-in it is.
      principal: {
        ownerId: `anon:${randomUUID()}`,
        kind: 'anonymous',
        roles: new Set(),
        assurance: 'minted',
      },
      input: { plan },
      body: JSON.stringify({ address: request.url }),
    });
    if (answer.ok) return (await answer.json()) as CompletedPlanSignIn;
    const { error } = (await answer.json()) as ErrorBody;
    log.warn(`A plan sign-in could not be finished: HTTP ${answer.status} ${error.code}`);
    return { reason: error.reason, code: error.code };
  } catch (error) {
    // The forwarder has said so already.
    if (error instanceof RuntimeUnavailableError) return { code: 'RUNTIME_UNAVAILABLE' };
    log.error('A plan sign-in callback failed:', error);
    return {};
  }
}
