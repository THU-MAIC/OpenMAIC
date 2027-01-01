/**
 * The `plans` resource: signing in to the account of a plan. The ChatGPT plan
 * is one connection of the whole installation, for the owner of a personal one
 * only; every other plan with an account is connected per owner, as a provider
 * in their model settings, where it is also read and disconnected.
 *
 * None of these is a command: an answer may hold an address to sign in at, and
 * nothing of it may be kept.
 */
import type { ErrorCode, HostErrorCode } from '@/runtime/contract';
import type { AuthenticatedCaller } from '@/runtime/server/auth';
import {
  json,
  refuse,
  type ErrorResult,
  type HandlerResult,
  type OperationAnswer,
  type OperationHandler,
} from '@/runtime/server/handler';
import {
  CHATGPT_PLAN_PROVIDER_ID,
  type ChatGPTPlanAttemptOutcome,
  type ChatGPTPlanErrorCode,
} from '@/lib/chatgpt-plan/shared';
import { supportedLocaleOf } from '@/lib/i18n/types';
import { createLogger } from '@/lib/logger';
import { isRetiredStoredOwner } from '@/lib/persistence/owner-merges';
import { ChatGPTPlanError, connectionErrorStatus } from '@/lib/server/chatgpt-plan/errors';
import { listChatGPTPlanModels } from '@/lib/server/chatgpt-plan/model';
import {
  acknowledgeChatGPTPlanNotice,
  beginChatGPTSignIn,
  chatGPTPlanStatus,
  chatGPTSignInAttempt,
  completeChatGPTSignIn,
  disconnectChatGPT,
  forgetChatGPTRegistration,
} from '@/lib/server/chatgpt-plan/session';
import { isPersonalInstallationOwner } from '@/lib/server/identity';
import { providerActionRequired } from '@/lib/server/llm-error-response';
import { PlanAccountProviderError } from '@/lib/server/plan-accounts/oauth';
import { accountPlan, planOffered } from '@/lib/server/plan-accounts/save';
import {
  cancelPlanSignIn as cancelAccountSignIn,
  completePlanSignIn as completeAccountSignIn,
  planSignInOutcome,
  returnsToThisMachine,
  startPlanSignIn as startAccountSignIn,
} from '@/lib/server/plan-accounts/sign-in';

import { commonRefusal, notFound, ownerRetired } from './owner-command';

const log = createLogger('Plans');

type Outcome = OperationAnswer<'checkPlanSignIn'>['outcome'];

/** How the ChatGPT connection names the end of a sign-in, in the contract's words. */
const CHATGPT_OUTCOMES: Record<ChatGPTPlanAttemptOutcome, Outcome> = {
  pending: 'pending',
  connected: 'connected',
  'sharing-disabled': 'sharing-disabled',
  cancelled: 'cancelled',
  'sign-in-expired': 'expired',
  'sign-in-denied': 'denied',
  'account-mismatch': 'account-mismatch',
  'sign-in-failed': 'failed',
  'invalid-callback': 'invalid-callback',
};

const chatGPTErrorCode = (code: ChatGPTPlanErrorCode): ErrorCode =>
  code === 'unavailable'
    ? 'PROVIDER_DISABLED'
    : code === 'upstream' || code === 'sign-in-failed'
      ? 'UPSTREAM_ERROR'
      : 'INVALID_REQUEST';

/**
 * A client words the failure by its `reason`. An account that has to sign in
 * is a 403: a 401 of the Runtime is about the caller.
 */
function refuseWithReason(
  status: number,
  code: ErrorCode | HostErrorCode,
  { message, reason, messageKey }: { message: string; reason?: string; messageKey?: string },
): ErrorResult {
  return {
    kind: 'error',
    status: status === 401 ? 403 : status,
    error: { code, message, reason, messageKey },
  };
}

const chatGPTRefusal = (error: ChatGPTPlanError) =>
  refuseWithReason(connectionErrorStatus(error), chatGPTErrorCode(error.code), {
    message: error.message,
    reason: error.code,
  });

async function chatGPT<T>(run: () => Promise<T>): Promise<T | ErrorResult> {
  try {
    return await run();
  } catch (error) {
    const action = providerActionRequired(error);
    if (action) return refuseWithReason(action.statusCode, 'PROVIDER_ACTION_REQUIRED', action);
    if (!(error instanceof ChatGPTPlanError)) throw error;
    if (error.code === 'upstream' || error.code === 'sign-in-failed') {
      log.warn('ChatGPT connection request failed:', error);
    }
    return chatGPTRefusal(error);
  }
}

/** Plan usage belongs to one person: only the owner of a personal installation gets through. */
const chatGPTFor = async <T>({ principal }: AuthenticatedCaller, run: () => Promise<T>) =>
  isPersonalInstallationOwner(principal)
    ? chatGPT(run)
    : chatGPTRefusal(new ChatGPTPlanError('unavailable'));

/** What only the ChatGPT plan has. Any other plan is read and disconnected with the model settings. */
const onlyChatGPT = async <T>(
  { caller, params }: { caller: AuthenticatedCaller; params: Readonly<Record<string, string>> },
  run: () => Promise<T>,
) => (params.plan === CHATGPT_PLAN_PROVIDER_ID ? chatGPTFor(caller, run) : notFound());

/** Run a request on what one owner has. A claimed owner has it no longer. */
async function forOwner<T>(
  { principal }: AuthenticatedCaller,
  run: (ownerId: string) => Promise<T>,
): Promise<T | ErrorResult> {
  if (await isRetiredStoredOwner(principal.ownerId)) return ownerRetired();
  try {
    return await run(principal.ownerId);
  } catch (error) {
    if (error instanceof PlanAccountProviderError) {
      log.warn('A plan sign-in could not start:', error);
      return refuse(502, 'PROVIDER_UNREACHABLE', 'The plan provider could not be reached');
    }
    const refusal = commonRefusal(error);
    if (!refusal) throw error;
    return refusal;
  }
}

export const getPlanConnection: OperationHandler<'getPlanConnection'> = (context) =>
  onlyChatGPT(context, async () => json(200, await chatGPTPlanStatus()));

export const listPlanModels: OperationHandler<'listPlanModels'> = (context) =>
  onlyChatGPT(context, async () =>
    json(200, { models: await listChatGPTPlanModels({ refresh: context.query.refresh }) }),
  );

export const startPlanSignIn: OperationHandler<'startPlanSignIn'> = async ({
  caller,
  params,
  body,
}) => {
  const locale = supportedLocaleOf(body.locale);
  if (params.plan === CHATGPT_PLAN_PROVIDER_ID) {
    return chatGPTFor(caller, async () => {
      const start = await beginChatGPTSignIn(body.origin, locale);
      return json(200, {
        attemptId: start.attemptId,
        url: start.authorizationUrl,
        expiresAt: start.expiresAt,
        flow: start.flow === 'loopback' ? 'browser' : 'paste',
      });
    });
  }
  const plan = accountPlan(params.plan!);
  if (!plan) return notFound();
  if (!planOffered(plan)) {
    return refuse(
      403,
      'PROVIDERS_NOT_ALLOWED',
      'This deployment does not let workspaces add providers',
    );
  }
  // Only the owner who started a code sign-in can ask how it stands. The page's earlier
  // answers set the owner cookie, so a caller still without one has a browser that drops
  // it (a `Secure` cookie over plain HTTP) and is somebody else on every request.
  if (caller.principal.assurance === 'minted' && !returnsToThisMachine(body.origin)) {
    log.warn(
      'A plan sign-in was refused: the browser did not send the owner cookie. ' +
        'Over plain HTTP other than localhost, set COOKIE_SECURE=0 and restart, or serve HTTPS.',
    );
    return refuse(409, 'COOKIES_NOT_KEPT', 'The browser does not keep the cookies of this site');
  }
  return forOwner(caller, async (ownerId) =>
    json(
      200,
      await startAccountSignIn(ownerId, plan, {
        origin: body.origin,
        mode: body.slots ?? 'keep',
        locale,
      }),
    ),
  );
};

/** How a sign-in of the caller stands, or how it ends when the caller gives it up. */
async function signInOutcome(
  caller: AuthenticatedCaller,
  { plan: id, attemptId }: Readonly<Record<string, string>>,
  cancel: boolean,
): Promise<HandlerResult<'checkPlanSignIn'>> {
  if (id === CHATGPT_PLAN_PROVIDER_ID) {
    return chatGPTFor(caller, async () =>
      json(200, { outcome: CHATGPT_OUTCOMES[await chatGPTSignInAttempt(attemptId!, cancel)] }),
    );
  }
  const plan = accountPlan(id!);
  if (!plan) return notFound();
  const answer = cancel ? cancelAccountSignIn : planSignInOutcome;
  return forOwner(caller, async (ownerId) =>
    json(200, { outcome: await answer(ownerId, plan.id, attemptId!) }),
  );
}

export const checkPlanSignIn: OperationHandler<'checkPlanSignIn'> = ({ caller, params }) =>
  signInOutcome(caller, params, false);

export const cancelPlanSignIn: OperationHandler<'cancelPlanSignIn'> = ({ caller, params }) =>
  signInOutcome(caller, params, true);

/**
 * Without `attemptId` the browser came back by itself, perhaps with none of
 * the caller's cookies: the single-use `state` alone says whose sign-in it is,
 * and who the caller is counts for nothing.
 */
export const completePlanSignIn: OperationHandler<'completePlanSignIn'> = async ({
  caller,
  params,
  body: { address, attemptId },
}) => {
  const plan = accountPlan(params.plan!);
  const isChatGPT = params.plan === CHATGPT_PLAN_PROVIDER_ID;
  if (!plan && !isChatGPT) return notFound();
  const callback = address.trim();
  const searchParams = URL.canParse(callback)
    ? new URL(callback).searchParams
    : new URLSearchParams();

  if (plan) {
    const complete = async (startedBy?: { ownerId: string; attemptId: string }) =>
      json<'completePlanSignIn'>(200, await completeAccountSignIn(plan, searchParams, startedBy));
    return attemptId === undefined
      ? complete()
      : forOwner(caller, (ownerId) => complete({ ownerId, attemptId }));
  }

  const complete = async (): Promise<HandlerResult<'completePlanSignIn'>> => {
    try {
      const result = await completeChatGPTSignIn(
        attemptId === undefined ? { params: searchParams } : { address, attemptId },
      );
      const { locale } = result;
      if (result.ok) {
        const outcome = result.sharingDisabled ? 'sharing-disabled' : 'connected';
        return json(200, { outcome, locale, returnTo: result.returnTo });
      }
      if (result.error.code === 'upstream' || result.error.code === 'sign-in-failed') {
        log.warn('A ChatGPT sign-in failed:', result.error);
      }
      return json(200, { outcome: endOf(result.error), locale });
    } catch (error) {
      // No sign-in waits for this address.
      if (!(error instanceof ChatGPTPlanError) || error.code === 'unavailable') throw error;
      return json(200, { outcome: endOf(error) });
    }
  };
  return attemptId === undefined ? chatGPT(complete) : chatGPTFor(caller, complete);
};

const endOf = ({ code }: ChatGPTPlanError): Outcome =>
  Object.hasOwn(CHATGPT_OUTCOMES, code)
    ? CHATGPT_OUTCOMES[code as ChatGPTPlanAttemptOutcome]
    : 'failed';

export const acknowledgePlanNotice: OperationHandler<'acknowledgePlanNotice'> = (context) =>
  onlyChatGPT(context, async () => {
    await acknowledgeChatGPTPlanNotice();
    return json(200, await chatGPTPlanStatus());
  });

export const forgetPlanRegistration: OperationHandler<'forgetPlanRegistration'> = (context) =>
  onlyChatGPT(context, async () => {
    await forgetChatGPTRegistration();
    return json(200, await chatGPTPlanStatus());
  });

export const disconnectPlan: OperationHandler<'disconnectPlan'> = (context) =>
  onlyChatGPT(context, async () => json(200, await disconnectChatGPT()));
