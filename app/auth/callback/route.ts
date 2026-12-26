import type { NextRequest } from 'next/server';

import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { callbackPage } from '@/lib/server/chatgpt-plan/route';
import { finishPlanSignIn } from '@/lib/server/runtime-forward/plan-callback';

export const runtime = 'nodejs';

/**
 * GET /auth/callback — where ChatGPT returns a browser on this machine after
 * sign-in (`http://127.0.0.1:<port>/auth/callback`). That origin has none of
 * the app's cookies: the sign-in's single-use `state` is what authorizes it.
 */
export async function GET(request: NextRequest) {
  return callbackPage(request, await finishPlanSignIn(CHATGPT_PLAN_PROVIDER_ID, request));
}
