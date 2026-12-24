import { PlanAccountRequestError, planAccountRoute } from '@/lib/server/plan-accounts/route';
import { cancelPlanSignIn, planSignInOutcome } from '@/lib/server/plan-accounts/sign-in';

export const runtime = 'nodejs';

/** POST /api/plan-accounts/attempt `{ attemptId, cancel? }` — how the caller's sign-in stands. */
export function POST(request: Request) {
  return planAccountRoute(request, async (ownerId, { attemptId, cancel }) => {
    if (typeof attemptId !== 'string' || !attemptId) {
      throw new PlanAccountRequestError(400, 'INVALID_REQUEST', 'Expected { attemptId }');
    }
    const answer = cancel === true ? cancelPlanSignIn : planSignInOutcome;
    return { outcome: await answer(ownerId, attemptId) };
  });
}
