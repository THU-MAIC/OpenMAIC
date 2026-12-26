/**
 * What the settings ask the server about a configured provider, by its id: the
 * server uses the stored key and endpoint, and no key leaves the browser.
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type CheckProviderBody,
  type ProviderModels,
} from '@/runtime/contract/generated/sdk';

import type { PlanQuota } from './plan-status';

// No token: the web server resolves the owner from the page's own identity.
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (input, init) => fetch(input, init),
});

/** Test a provider. `error` is the server's own text, for next to the test; a lost connection throws. */
export async function testProvider(
  id: string,
  body: CheckProviderBody,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await runtime.checkProvider({ id, body });
    return { success: true };
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) throw error;
    return { success: false, error: error.message };
  }
}

/** The language models a provider of the workspace has; a refusal is the SDK's `RuntimeApiError`. */
export const listProviderModels = (id: string): Promise<ProviderModels> =>
  runtime.listProviderModels({ id });

/** What is left of the plan behind a provider; `unavailable` also when nobody answers. */
export const readProviderQuota = (id: string): Promise<PlanQuota> =>
  runtime.getProviderQuota({ id }).catch(() => ({ status: 'unavailable' }) as const);
