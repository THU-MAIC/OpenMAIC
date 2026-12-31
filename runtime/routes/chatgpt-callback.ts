import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { callbackPage } from '@/lib/server/chatgpt-plan/route';
import type { CallRuntime } from '@/lib/server/runtime-forward/forward';
import { finishPlanSignIn } from '@/lib/server/runtime-forward/plan-callback';

/**
 * GET /auth/callback — where ChatGPT returns a browser on this machine after
 * sign-in (`http://127.0.0.1:<port>/auth/callback`). That origin has none of
 * the app's cookies: the sign-in's single-use `state` is what authorizes it.
 */
export async function GET(request: Request, _params: unknown, call: CallRuntime) {
  return callbackPage(request, await finishPlanSignIn(CHATGPT_PLAN_PROVIDER_ID, request, call));
}
